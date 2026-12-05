/**
 * Cenários do benchmark de servidor. Todos os alvos precisam responder
 * exatamente o mesmo corpo e content-type, senão a comparação não vale.
 */
export const TEXT_BODY = 'Hello, World!';
export const JSON_BODY = { message: 'Hello, World!' } as const;

export interface Scenario {
  readonly name: string;
  readonly path: string;
  readonly description: string;
}

export const scenarios: readonly Scenario[] = [
  { name: 'plaintext', path: '/', description: 'GET / -> "Hello, World!" (text/plain)' },
  { name: 'json', path: '/json', description: 'GET /json -> {"message":"Hello, World!"}' },
  { name: 'params', path: '/users/42', description: 'GET /users/:id -> {"id":"42"}' },
];
