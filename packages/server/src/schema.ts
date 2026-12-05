/**
 * Schemas tipados, no estilo TypeBox/Zod, mas com uma diferença: cada schema é
 * compilado uma vez para funções JavaScript especializadas (codegen com
 * `new Function`):
 *
 * - `compileValidator(schema)`: valida (e opcionalmente converte strings de
 *   params/query em número/booleano) sem recursão genérica nem closures;
 * - `compileSerializer(schema)`: projeta o valor num objeto de formato fixo, só
 *   com os campos do schema (campos extras nunca vazam para a resposta), e usa o
 *   JSON.stringify nativo.
 *
 * `Infer<typeof schema>` dá o tipo TypeScript correspondente.
 */

declare const OUT: unique symbol;

interface Base<Out> {
  /** Só existe no tipo: carrega o tipo de saída para `Infer`. */
  readonly [OUT]?: Out;
}

export interface StringSchema extends Base<string> {
  readonly kind: 'string';
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
  readonly format?: 'email' | 'uuid';
}
export interface NumberSchema extends Base<number> {
  readonly kind: 'number' | 'integer';
  readonly min?: number;
  readonly max?: number;
}
export interface BooleanSchema extends Base<boolean> {
  readonly kind: 'boolean';
}
export interface LiteralSchema<V extends string | number | boolean> extends Base<V> {
  readonly kind: 'literal';
  readonly values: readonly V[];
}
export interface ArraySchema<I extends Schema> extends Base<Infer<I>[]> {
  readonly kind: 'array';
  readonly items: I;
  readonly minItems?: number;
  readonly maxItems?: number;
}
export type Shape = Readonly<Record<string, Schema>>;
export interface ObjectSchema<S extends Shape = Shape> extends Base<ObjectOut<S>> {
  readonly kind: 'object';
  readonly shape: S;
}
export interface OptionalSchema<I extends Schema> extends Base<Infer<I> | undefined> {
  readonly kind: 'optional';
  readonly inner: I;
}
export interface NullableSchema<I extends Schema> extends Base<Infer<I> | null> {
  readonly kind: 'nullable';
  readonly inner: I;
}

export type Schema =
  | StringSchema
  | NumberSchema
  | BooleanSchema
  | LiteralSchema<string | number | boolean>
  | ArraySchema<any>
  | ObjectSchema<any>
  | OptionalSchema<any>
  | NullableSchema<any>;

export type Infer<S> = S extends Base<infer O> ? O : never;

type OptionalKeys<S extends Shape> = { [K in keyof S]: S[K] extends OptionalSchema<any> ? K : never }[keyof S];
type Simplify<T> = { [K in keyof T]: T[K] } & {};
export type ObjectOut<S extends Shape> = Simplify<
  { -readonly [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> } & {
    -readonly [K in OptionalKeys<S>]?: S[K] extends OptionalSchema<infer I> ? Infer<I> : never;
  }
>;

type Opts<T> = Omit<T, 'kind' | typeof OUT>;

export const t = {
  string: (opts: Opts<StringSchema> = {}): StringSchema => ({ kind: 'string', ...opts }),
  number: (opts: Opts<NumberSchema> = {}): NumberSchema => ({ kind: 'number', ...opts }),
  integer: (opts: Opts<NumberSchema> = {}): NumberSchema => ({ ...opts, kind: 'integer' }),
  boolean: (): BooleanSchema => ({ kind: 'boolean' }),
  literal: <const V extends string | number | boolean>(...values: V[]): LiteralSchema<V> => ({ kind: 'literal', values }),
  array: <I extends Schema>(items: I, opts: Opts<Omit<ArraySchema<I>, 'items'>> = {}): ArraySchema<I> => ({
    kind: 'array',
    items,
    ...opts,
  }),
  object: <S extends Shape>(shape: S): ObjectSchema<S> => ({ kind: 'object', shape }),
  optional: <I extends Schema>(inner: I): OptionalSchema<I> => ({ kind: 'optional', inner }),
  nullable: <I extends Schema>(inner: I): NullableSchema<I> => ({ kind: 'nullable', inner }),
} as const;

export interface Issue {
  readonly path: string;
  readonly message: string;
}

/** Devolve null se válido, senão a lista de problemas. Pode converter valores no lugar (coerce). */
export type Validator = (value: unknown) => Issue[] | null;
export type Serializer = (value: unknown) => string;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Gen {
  vars = 0;
  refs: unknown[] = [];
  ref(v: unknown): string {
    this.refs.push(v);
    return `refs[${this.refs.length - 1}]`;
  }
  v(prefix = 'v'): string {
    return `${prefix}${this.vars++}`;
  }
}

const issue = (path: string, message: string): string =>
  `(issues ??= []).push({ path: ${path}, message: ${JSON.stringify(message)} });`;

const describe = (s: Schema): string => {
  switch (s.kind) {
    case 'integer':
      return 'inteiro';
    case 'number':
      return 'número';
    case 'string':
      return 'texto';
    case 'boolean':
      return 'booleano';
    case 'array':
      return 'lista';
    case 'object':
      return 'objeto';
    default:
      return s.kind;
  }
};

/**
 * Gera o código que valida `lv` (expressão atribuível). `path` é uma expressão JS
 * que produz o caminho, só avaliada quando há erro.
 */
function genValidate(g: Gen, s: Schema, lv: string, path: string, coerce: boolean): string {
  const v = g.v();
  let code = `let ${v} = ${lv};\n`;
  switch (s.kind) {
    case 'optional':
      return `${code}if (${v} !== undefined) {\n${genValidate(g, s.inner, lv, path, coerce)}}\n`;
    case 'nullable':
      return `${code}if (${v} !== null) {\n${genValidate(g, s.inner, lv, path, coerce)}}\n`;
    case 'string': {
      const checks: string[] = [];
      if (s.minLength !== undefined) checks.push(`if (${v}.length < ${s.minLength}) ${issue(path, `mínimo de ${s.minLength} caracteres`)}`);
      if (s.maxLength !== undefined) checks.push(`if (${v}.length > ${s.maxLength}) ${issue(path, `máximo de ${s.maxLength} caracteres`)}`);
      if (s.pattern !== undefined) checks.push(`if (!${g.ref(s.pattern)}.test(${v})) ${issue(path, `não segue o padrão ${s.pattern.source}`)}`);
      if (s.format === 'email') checks.push(`if (!${g.ref(EMAIL)}.test(${v})) ${issue(path, 'e-mail inválido')}`);
      if (s.format === 'uuid') checks.push(`if (!${g.ref(UUID)}.test(${v})) ${issue(path, 'uuid inválido')}`);
      return `${code}if (typeof ${v} !== 'string') { ${issue(path, 'esperava texto')} } else {\n${checks.join('\n')}\n}\n`;
    }
    case 'number':
    case 'integer': {
      if (coerce) {
        code += `if (typeof ${v} === 'string' && ${v} !== '') { const n = Number(${v}); if (n === n) ${lv} = ${v} = n; }\n`;
      }
      const ok = s.kind === 'integer' ? `Number.isInteger(${v})` : `Number.isFinite(${v})`;
      const checks: string[] = [];
      if (s.min !== undefined) checks.push(`if (${v} < ${s.min}) ${issue(path, `mínimo ${s.min}`)}`);
      if (s.max !== undefined) checks.push(`if (${v} > ${s.max}) ${issue(path, `máximo ${s.max}`)}`);
      return `${code}if (typeof ${v} !== 'number' || !${ok}) { ${issue(path, `esperava ${describe(s)}`)} } else {\n${checks.join('\n')}\n}\n`;
    }
    case 'boolean':
      if (coerce) {
        code += `if (${v} === 'true' || ${v} === '1') ${lv} = ${v} = true; else if (${v} === 'false' || ${v} === '0') ${lv} = ${v} = false;\n`;
      }
      return `${code}if (typeof ${v} !== 'boolean') ${issue(path, 'esperava booleano')}\n`;
    case 'literal': {
      const allowed = s.values.map((x) => JSON.stringify(x));
      if (coerce && s.values.some((x) => typeof x !== 'string')) {
        // query/params chegam como texto: compara pela forma textual
        const map = new Map(s.values.map((x) => [String(x), x]));
        code += `if (typeof ${v} === 'string' && ${g.ref(map)}.has(${v})) ${lv} = ${v} = ${g.ref(map)}.get(${v});\n`;
      }
      return `${code}if (${allowed.map((a) => `${v} !== ${a}`).join(' && ')}) ${issue(path, `esperava um de: ${s.values.join(', ')}`)}\n`;
    }
    case 'array': {
      const i = g.v('i');
      const checks: string[] = [];
      if (s.minItems !== undefined) checks.push(`if (${v}.length < ${s.minItems}) ${issue(path, `mínimo de ${s.minItems} itens`)}`);
      if (s.maxItems !== undefined) checks.push(`if (${v}.length > ${s.maxItems}) ${issue(path, `máximo de ${s.maxItems} itens`)}`);
      const item = genValidate(g, s.items, `${v}[${i}]`, `${path} + "[" + ${i} + "]"`, coerce);
      return `${code}if (!Array.isArray(${v})) { ${issue(path, 'esperava lista')} } else {\n${checks.join('\n')}\nfor (let ${i} = 0; ${i} < ${v}.length; ${i}++) {\n${item}}\n}\n`;
    }
    case 'object': {
      const fields = Object.entries(s.shape as Shape).map(([k, child]) => {
        const childPath = path === '""' ? JSON.stringify(k) : `${path} + ${JSON.stringify(`.${k}`)}`;
        const required =
          child.kind === 'optional' ? '' : `if (${v}[${JSON.stringify(k)}] === undefined) { ${issue(childPath, 'obrigatório')} } else\n`;
        return `${required}{\n${genValidate(g, child, `${v}[${JSON.stringify(k)}]`, childPath, coerce)}}\n`;
      });
      return `${code}if (typeof ${v} !== 'object' || ${v} === null || Array.isArray(${v})) { ${issue(path, 'esperava objeto')} } else {\n${fields.join('')}}\n`;
    }
  }
}

export interface ValidatorOptions {
  /** Converte texto em número/booleano (para params e query, que sempre chegam como texto). */
  readonly coerce?: boolean;
}

export function compileValidator(schema: Schema, options: ValidatorOptions = {}): Validator {
  const g = new Gen();
  const body = genValidate(g, schema, 'box.value', '""', options.coerce ?? false);
  // `box` permite converter (coerce) até o valor raiz.
  const src = `return function validate(value) {\nlet issues = null;\nconst box = { value };\n${body}return issues;\n};`;
  return new Function('refs', src)(g.refs) as Validator;
}

/** Schema que só tem primitivos: o valor pode ir direto para o JSON.stringify. */
function isFlat(s: Schema): boolean {
  switch (s.kind) {
    case 'optional':
    case 'nullable':
      return isFlat(s.inner);
    case 'array':
      return isFlat(s.items);
    case 'object':
      return false;
    default:
      return true;
  }
}

/**
 * Gera a expressão que projeta `v` num valor só com os campos do schema.
 * Objetos viram literais com as chaves em ordem fixa (mesma hidden class sempre),
 * o que mantém o JSON.stringify do V8 no caminho rápido.
 */
function genProject(g: Gen, s: Schema, v: string): string {
  switch (s.kind) {
    case 'optional':
      return isFlat(s.inner) ? v : `(${v} === undefined ? undefined : ${genProject(g, s.inner, v)})`;
    case 'nullable':
      return isFlat(s.inner) ? v : `(${v} == null ? null : ${genProject(g, s.inner, v)})`;
    case 'array': {
      if (isFlat(s.items)) return v;
      const fn = g.v('arr');
      const item = genProject(g, s.items, 'a[i]');
      g.refs.push(
        new Function(
          'refs',
          `return function ${fn}(a) { const out = new Array(a.length); for (let i = 0; i < a.length; i++) out[i] = ${item}; return out; };`,
        )(g.refs),
      );
      return `refs[${g.refs.length - 1}](${v})`;
    }
    case 'object': {
      const fn = g.v('obj');
      const fields = Object.entries(s.shape as Shape).map(
        ([k, c]) => `${JSON.stringify(k)}: ${genProject(g, c, `o[${JSON.stringify(k)}]`)}`,
      );
      g.refs.push(new Function('refs', `return function ${fn}(o) { return { ${fields.join(', ')} }; };`)(g.refs));
      return `refs[${g.refs.length - 1}](${v})`;
    }
    default:
      return v;
  }
}

/**
 * Serializador gerado a partir do schema. Medimos duas estratégias: concatenar
 * strings no código gerado (estilo fast-json-stringify) e projetar o valor num
 * objeto com formato fixo antes do JSON.stringify. No V8 14 o JSON.stringify
 * nativo ganha da concatenação (~1,8x), então ficamos com a projeção: ela custa
 * só alguns por cento a mais que um JSON.stringify direto, e garante que só os
 * campos do schema saem na resposta.
 */
export function compileSerializer(schema: Schema): Serializer {
  const g = new Gen();
  const expr = genProject(g, schema, 'value');
  return new Function('refs', `return function serialize(value) { return JSON.stringify(${expr}); };`)(g.refs) as Serializer;
}
