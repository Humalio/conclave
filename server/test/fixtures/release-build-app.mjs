import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const prompt = 'Build a small browser to-do app in the work folder. It must list tasks, add a task and mark it complete. Use only Node.js built-ins. Include a README with the start and test commands and automated tests.';
export const requiredPaths = ['README.md', 'app.mjs', 'app.test.mjs'];

export async function build(folder, save = (path, text) => writeFile(join(folder, path), text)) {
  await save('README.md', '# To-do\n\nStart with `node app.mjs`.\n\nRun tests with `node --test app.test.mjs`.\n');
  await save('app.mjs', `import { createServer } from 'node:http';
const tasks = [];
const page = '<!doctype html><title>To-do</title><h1>To-do</h1><form><input aria-label="Task" required><button>Add</button></form><ul></ul><script src="/ui.js"></script>';
const ui = \`async function render() {
  const tasks = await (await fetch('/tasks')).json();
  document.querySelector('ul').replaceChildren(...tasks.map(task => {
    const row = document.createElement('li');
    const label = document.createElement('label');
    const done = document.createElement('input');
    done.type = 'checkbox';
    done.checked = task.done;
    done.addEventListener('change', async () => {
      await fetch('/tasks/' + task.id, { method: 'PATCH' });
      await render();
    });
    label.append(done, task.title);
    row.append(label);
    return row;
  }));
}
document.querySelector('form').addEventListener('submit', async event => {
  event.preventDefault();
  const input = event.target.querySelector('input');
  await fetch('/tasks', { method: 'POST', body: input.value });
  input.value = '';
  await render();
});
render();\`;
export const server = createServer(async (req, res) => {
  const { method, url } = req;
  const send = (status, type, body) => res.writeHead(status, { 'content-type': type }).end(body);
  if (method === 'GET' && url === '/') return send(200, 'text/html', page);
  if (method === 'GET' && url === '/ui.js') return send(200, 'text/javascript', ui);
  if (method === 'GET' && url === '/tasks') return send(200, 'application/json', JSON.stringify(tasks));
  if (method === 'POST' && url === '/tasks') {
    let title = '';
    for await (const chunk of req) {
      title += chunk;
      if (title.length > 200) return send(413, 'text/plain', 'Task too long');
    }
    if (!title.trim()) return send(400, 'text/plain', 'Task required');
    tasks.push({ id: tasks.length + 1, title: title.trim(), done: false });
    return send(201, 'text/plain', 'Created');
  }
  if (method === 'PATCH' && url.startsWith('/tasks/')) {
    const item = tasks.find(task => task.id === Number(url.slice(7)));
    if (item) { item.done = !item.done; return send(204, 'text/plain', ''); }
  }
  send(404, 'text/plain', 'Not found');
});
server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', () => console.log(server.address().port));
`);
  await save('app.test.mjs', `import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { server } from './app.mjs';
test('list, add and complete a task', async t => {
  if (!server.listening) await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const list = async () => (await fetch(base + '/tasks')).json();
  assert.deepEqual(await list(), []);
  assert.equal((await fetch(base + '/tasks', {method: 'POST', body: 'Test the app'})).status, 201);
  assert.deepEqual(await list(), [{id: 1, title: 'Test the app', done: false}]);
  assert.equal((await fetch(base + '/tasks/1', {method: 'PATCH'})).status, 204);
  assert.equal((await list())[0].done, true);
});
`);
}

export async function verify(folder) {
  const readme = await readFile(join(folder, 'README.md'), 'utf8');
  // Run only the expected README commands, from the directory in which the team built them.
  assert.match(readme, /Start with `node app\.mjs`\./);
  assert.match(readme, /Run tests with `node --test app\.test\.mjs`\./);
  await promisify(execFile)(process.execPath, ['--test', 'app.test.mjs'], { cwd: folder, timeout: 5000 });
  const app = spawn(process.execPath, ['app.mjs'], { cwd: folder, env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => app.once('close', resolve));
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('App did not start')), 5000);
      app.stdout.once('data', data => { clearTimeout(timer); resolve(Number(data.toString().trim())); });
      app.once('error', error => { clearTimeout(timer); reject(error); });
      app.once('close', () => { clearTimeout(timer); reject(new Error('App exited before it reported its port')); });
    });
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const response = await fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<form>/);
  } finally {
    app.kill();
    await closed;
  }
}
