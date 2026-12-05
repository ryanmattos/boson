/**
 * Roteador do client: History API + o mesmo tipo de match por segmento do servidor.
 *
 *   const router = createRouter({
 *     '/': () => Home(),
 *     '/users/:id': (p) => User(p.id),
 *   }, { notFound: () => html`<h1>404</h1>` });
 *   mount(() => html`<nav>...</nav>${router.view}`, document.body);
 *
 * Cliques em `<a href="/...">` do mesmo site viram navegação sem recarregar
 * (um listener só, no document). `router.view` é uma função reativa: a página
 * anterior é descartada (effects e listeners dela) quando a rota muda.
 */
import { computed, signal, type Accessor } from './reactive.ts';
import type { Child } from './template.ts';

export type Params = Readonly<Record<string, string>>;
export type RouteView = (params: Params) => Child;

interface CompiledRoute {
  readonly segments: readonly string[];
  readonly view: RouteView;
  readonly wildcard: boolean;
}

export interface Router {
  /** Caminho atual (sem query). */
  readonly path: Accessor<string>;
  /** Parâmetros da rota atual. */
  readonly params: Accessor<Params>;
  /** Conteúdo da rota atual: use direto num buraco de conteúdo. */
  readonly view: () => Child;
  navigate(to: string, options?: { replace?: boolean }): void;
  /** Remove os listeners globais. */
  dispose(): void;
}

export interface RouterOptions {
  readonly notFound?: () => Child;
  /** Prefixo da aplicação (ex.: '/app'). */
  readonly base?: string;
}

function compileRoutes(routes: Readonly<Record<string, RouteView>>): CompiledRoute[] {
  const list = Object.entries(routes).map(([path, view]) => {
    const segments = path.split('/').filter((s) => s !== '');
    return { segments, view, wildcard: segments[segments.length - 1] === '*' };
  });
  // Mais específicas primeiro: mais segmentos estáticos, curinga por último.
  const score = (r: CompiledRoute): number =>
    (r.wildcard ? -1000 : 0) + r.segments.reduce((s, seg) => s + (seg.startsWith(':') ? 1 : 2), 0);
  return list.sort((a, b) => score(b) - score(a));
}

function match(routes: readonly CompiledRoute[], path: string): { route: CompiledRoute; params: Params } | null {
  const parts = path.split('/').filter((s) => s !== '');
  outer: for (const route of routes) {
    const segs = route.segments;
    if (!route.wildcard && segs.length !== parts.length) continue;
    if (route.wildcard && parts.length < segs.length - 1) continue;
    const params: Record<string, string> = {};
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      if (seg === '*') {
        params['*'] = parts.slice(i).map(decodeURIComponent).join('/');
        break;
      }
      const part = parts[i]!;
      if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(part);
      else if (seg !== part) continue outer;
    }
    return { route, params };
  }
  return null;
}

export function createRouter(routes: Readonly<Record<string, RouteView>>, options: RouterOptions = {}): Router {
  const base = (options.base ?? '').replace(/\/$/, '');
  const compiled = compileRoutes(routes);
  const current = (): string => {
    const p = location.pathname;
    return base !== '' && p.startsWith(base) ? p.slice(base.length) || '/' : p;
  };
  const [path, setPath] = signal(current());
  const matched = computed(() => match(compiled, path()), { equals: false });

  const navigate = (to: string, opts: { replace?: boolean } = {}): void => {
    const url = new URL(to, location.href);
    if (opts.replace === true) history.replaceState(null, '', base + url.pathname + url.search + url.hash);
    else history.pushState(null, '', base + url.pathname + url.search + url.hash);
    setPath(current());
  };

  const onPop = (): void => {
    setPath(current());
  };
  const onClick = (e: MouseEvent): void => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.('a');
    if (a === null || a === undefined || a.target !== '' || a.hasAttribute('download')) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || (base !== '' && !url.pathname.startsWith(base))) return;
    e.preventDefault();
    navigate(base !== '' ? url.pathname.slice(base.length) + url.search + url.hash : url.pathname + url.search + url.hash);
  };
  addEventListener('popstate', onPop);
  document.addEventListener('click', onClick);

  return {
    path,
    params: () => matched()?.params ?? {},
    view: () => {
      const m = matched();
      if (m === null) return options.notFound?.() ?? null;
      return m.route.view(m.params);
    },
    navigate,
    dispose: () => {
      removeEventListener('popstate', onPop);
      document.removeEventListener('click', onClick);
    },
  };
}
