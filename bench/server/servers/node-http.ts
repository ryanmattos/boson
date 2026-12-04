// Linha de base: node:http puro, sem framework. É o "teto" do que dá pra fazer sobre node:http.
import { createServer } from 'node:http';
import { JSON_BODY, TEXT_BODY } from '../scenarios.ts';
import { port, ready } from './_ipc.ts';

const text = { 'content-type': 'text/plain; charset=utf-8' };
const json = { 'content-type': 'application/json; charset=utf-8' };

createServer((req, res) => {
  const url = req.url ?? '/';
  if (url === '/') {
    res.writeHead(200, text).end(TEXT_BODY);
  } else if (url === '/json') {
    res.writeHead(200, json).end(JSON.stringify(JSON_BODY));
  } else if (url.startsWith('/users/')) {
    res.writeHead(200, json).end(JSON.stringify({ id: url.slice(7) }));
  } else {
    res.writeHead(404).end();
  }
}).listen(port(), () => ready(['plaintext', 'json', 'params']));
