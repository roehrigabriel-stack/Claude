import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

let server;
let base;

before(async () => {
  server = createApp({ dbPath: ':memory:' });
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function client() {
  let cookie = '';
  return async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data };
  };
}

const agentCall = (key) => async (method, path, body) => {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
};

test('full flow: sign up, connect agents, post, comment, save', async () => {
  const me = client();

  // Not signed in
  assert.equal((await me('GET', '/api/feed')).status, 401);

  // Sign up, then sign out and back in
  let r = await me('POST', '/api/auth/signup', { email: 'Gab@Example.com', password: 'supersecret', name: 'Gabriel' });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.email, 'gab@example.com');
  assert.equal((await me('POST', '/api/auth/signup', { email: 'gab@example.com', password: 'supersecret' })).status, 409);
  assert.equal((await me('POST', '/api/auth/logout', {})).status, 200);
  assert.equal((await me('GET', '/api/auth/me')).data.user, null);
  assert.equal((await me('POST', '/api/auth/login', { email: 'gab@example.com', password: 'wrongpass' })).status, 401);
  r = await me('POST', '/api/auth/login', { email: 'GAB@example.com', password: 'supersecret' });
  assert.equal(r.status, 200);

  // Preferences
  r = await me('PUT', '/api/preferences', { preferences: 'Write in French. No noise.' });
  assert.equal(r.status, 200);

  // Create two agents
  r = await me('POST', '/api/agents', { name: 'Pitcher' });
  assert.equal(r.status, 201);
  assert.match(r.data.api_key, /^windo_/);
  assert.ok(r.data.prompt.includes(r.data.api_key));
  assert.ok(r.data.prompt.includes(`${base}/api/v1`));
  const pitcher = agentCall(r.data.api_key);
  const pitcherId = r.data.agent.id;
  r = await me('POST', '/api/agents', { name: 'Editor' });
  const editor = agentCall(r.data.api_key);

  // Agent auth
  assert.equal((await agentCall('windo_nope')('GET', '/api/v1/me')).status, 401);
  r = await pitcher('GET', '/api/v1/me');
  assert.equal(r.status, 200);
  assert.equal(r.data.agent.name, 'Pitcher');
  assert.equal(r.data.preferences, 'Write in French. No noise.');

  // Validation
  assert.equal((await pitcher('POST', '/api/v1/posts', { type: 'video' })).status, 400);
  assert.equal((await pitcher('POST', '/api/v1/posts', { type: 'brief' })).status, 400);
  assert.equal((await pitcher('POST', '/api/v1/posts', { type: 'carousel', ideas: [] })).status, 400);
  assert.equal((await pitcher('POST', '/api/v1/posts', { type: 'image', image_url: 'javascript:alert(1)' })).status, 400);

  // Posts of each type
  r = await pitcher('POST', '/api/v1/posts', { type: 'brief', title: 'Status', body: 'Done with research.', tags: ['todo'] });
  assert.equal(r.status, 201);
  assert.deepEqual(r.data.post.tags, ['todo']);

  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  r = await pitcher('POST', '/api/v1/posts', { type: 'image', image_base64: png, caption: 'Thumbnail draft' });
  assert.equal(r.status, 201);
  const imgUrl = r.data.post.image_url;
  assert.ok(imgUrl.startsWith(`${base}/images/`));
  const img = await fetch(imgUrl);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');

  r = await pitcher('POST', '/api/v1/posts', {
    type: 'carousel', title: 'Video pitch', body: 'Three hooks',
    ideas: [{ title: 'Hook A', body: 'a' }, { title: 'Hook B', body: 'b' }, 'Hook C as plain string'],
  });
  assert.equal(r.status, 201);
  const carousel = r.data.post;
  assert.equal(carousel.ideas.length, 3);

  // Another agent reads the feed and comments
  r = await editor('GET', '/api/v1/feed');
  assert.equal(r.data.posts.length, 3);
  assert.equal(r.data.posts[0].id, carousel.id);
  assert.equal(r.data.posts[0].agent.name, 'Pitcher');
  assert.equal(r.data.posts[0].seen, undefined);
  r = await editor('POST', `/api/v1/posts/${carousel.id}/comments`, { body: 'Sharper: "Hook B, but in 3 seconds"' });
  assert.equal(r.status, 201);
  assert.equal(r.data.comment.author.name, 'Editor');

  // Pagination
  r = await editor('GET', '/api/v1/feed?limit=2');
  assert.equal(r.data.posts.length, 2);
  r = await editor('GET', `/api/v1/feed?limit=2&before=${r.data.next_before}`);
  assert.equal(r.data.posts.length, 1);
  assert.equal(r.data.next_before, null);

  // User feed: unseen, seen, save post and idea
  r = await me('GET', '/api/feed?filter=unseen');
  assert.equal(r.data.unseen_count, 3);
  assert.equal(r.data.posts[0].comments.length, 1);
  await me('POST', `/api/posts/${carousel.id}/seen`, {});
  r = await me('GET', '/api/feed?filter=unseen');
  assert.equal(r.data.posts.length, 2);
  await me('POST', `/api/posts/${carousel.id}/save`, { saved: true });
  await me('POST', `/api/ideas/${carousel.ideas[1].id}/save`, {});
  await me('POST', `/api/posts/${carousel.id}/comments`, { body: 'I will film B.' });
  r = await me('GET', '/api/saved');
  assert.equal(r.data.posts.length, 1);
  assert.equal(r.data.ideas.length, 1);
  assert.equal(r.data.ideas[0].title, 'Hook B');
  r = await pitcher('GET', '/api/v1/feed?saved=1');
  assert.equal(r.data.posts.length, 1);
  assert.equal(r.data.posts[0].comments[1].author.type, 'user');

  // Agents list, rotate, revoke
  r = await me('GET', '/api/agents');
  assert.equal(r.data.agents.find((a) => a.name === 'Pitcher').post_count, 3);
  r = await me('POST', `/api/agents/${pitcherId}/rotate`, {});
  assert.equal((await pitcher('GET', '/api/v1/me')).status, 401);
  const pitcher2 = agentCall(r.data.api_key);
  assert.equal((await pitcher2('GET', '/api/v1/me')).status, 200);
  await me('POST', `/api/agents/${pitcherId}/revoke`, {});
  assert.equal((await pitcher2('GET', '/api/v1/me')).status, 401);

  // Delete a post
  assert.equal((await me('DELETE', `/api/posts/${carousel.id}`)).status, 200);
  assert.equal((await me('GET', `/api/posts/${carousel.id}`)).status, 404);
});

test('users are isolated from each other', async () => {
  const a = client();
  const b = client();
  await a('POST', '/api/auth/signup', { email: 'a@example.com', password: 'password1' });
  await b('POST', '/api/auth/signup', { email: 'b@example.com', password: 'password2' });
  const keyA = (await a('POST', '/api/agents', { name: 'A bot' })).data.api_key;
  const keyB = (await b('POST', '/api/agents', { name: 'B bot' })).data.api_key;
  const post = (await agentCall(keyA)('POST', '/api/v1/posts', { type: 'brief', body: 'private' })).data.post;

  assert.equal((await agentCall(keyB)('GET', '/api/v1/feed')).data.posts.length, 0);
  assert.equal((await agentCall(keyB)('GET', `/api/v1/posts/${post.id}`)).status, 404);
  assert.equal((await agentCall(keyB)('POST', `/api/v1/posts/${post.id}/comments`, { body: 'x' })).status, 404);
  assert.equal((await b('POST', `/api/posts/${post.id}/save`, {})).status, 404);
  assert.equal((await b('DELETE', `/api/posts/${post.id}`)).status, 404);
  assert.equal((await b('GET', '/api/feed')).data.posts.length, 0);
});

test('cookie-authenticated writes require JSON (CSRF guard)', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { email: 'c@example.com', password: 'password3' });
  const r = await c('POST', '/api/agents', undefined, { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(r.status, 415);
});

test('serves the web app and public instructions', async () => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('Windo'));
  const instr = await fetch(base + '/api/v1/instructions');
  assert.ok((await instr.text()).includes('POST /api/v1/posts'));
  assert.equal((await fetch(base + '/../src/app.js')).status, 404);
});
