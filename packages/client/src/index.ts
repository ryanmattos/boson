/**
 * @boson/client: reatividade fina (signals), templates compilados direto para
 * operações no DOM (sem virtual DOM), listas com chave e roteador.
 */
export { signal, computed, effect, batch, untrack, onCleanup, root } from './reactive.ts';
export type { Accessor, Setter, SignalOptions } from './reactive.ts';
export { html, mount, directive } from './template.ts';
export type { Child, Directive } from './template.ts';
export { each } from './list.ts';
export type { EachOptions } from './list.ts';
export { createRouter } from './router.ts';
export type { Router, RouterOptions, RouteView, Params } from './router.ts';
