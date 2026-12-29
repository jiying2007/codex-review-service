'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { GitLabClient } = require('../src/gitlab');
const { Publisher } = require('../src/publication');
const { Store } = require('../src/db');

function summaryFixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let head = 'a';
  const notes = [];
  const gitlab = {
    statusAuthor: { id: 1, username: 'bot' },
    upsertSummary: GitLabClient.prototype.upsertSummary,
    getMergeRequest: async () => ({ state: 'opened', diff_refs: { head_sha: head, start_sha: 'base' } }),
    listNotes: async () => ({ complete: true, items: [...notes] }),
    async createNote(project, mr, body, { beforeSend }) {
      await beforeSend();
      const note = { id: notes.length + 1, author: { id: 1 }, body };
      notes.push(note);
      return note;
    },
    async updateNote(project, mr, id, body, { beforeSend }) {
      await beforeSend();
      const note = notes.find(item => item.id === id);
      note.body = body;
      return note;
    }
  };
  const publisher = () => new Publisher({ config: {}, store, gitlab });
  function enqueue(headSha, body) {
    store.enqueuePublication({ projectId: 7, mrIid: 9, type: 'summary', dedupeKey: body, payload: { headSha, startSha: 'base', body } });
    return store.claimPublication();
  }
  return { gitlab, publisher, notes, enqueue, setHead: value => { head = value; } };
}

test('a newer MR head prevents an older paused summary write', async t => {
  const fixture = summaryFixture(t), publisher = fixture.publisher();
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const listed = new Promise(resolve => { entered = resolve; });
  const list = fixture.gitlab.listNotes;
  fixture.gitlab.listNotes = async () => { entered(); await blocked; return list(); };
  const old = publisher.publishSummary(fixture.enqueue('a', 'old summary'));
  await listed;
  fixture.setHead('b');
  const current = publisher.publishSummary(fixture.enqueue('b', 'new summary'));
  release();
  assert.deepEqual(await old, { cancelled: true });
  assert.deepEqual(await current, { remoteId: '1' });
  assert.equal(fixture.notes.length, 1);
  assert.match(fixture.notes[0].body, /^new summary/);
});

test('a newer run of the same snapshot prevents a late retry from replacing its summary', async t => {
  const fixture = summaryFixture(t);
  const old = fixture.enqueue('a', 'old summary');
  const current = fixture.enqueue('a', 'new summary');
  assert.deepEqual(await fixture.publisher().publishSummary(current), { remoteId: '1' });
  assert.deepEqual(await fixture.publisher().publishSummary(old), { cancelled: true });
  assert.match(fixture.notes[0].body, /^new summary/);
});

test('a lost create response is retried by discovering the existing identical note', async t => {
  const fixture = summaryFixture(t);
  const create = fixture.gitlab.createNote;
  fixture.gitlab.createNote = async (...args) => {
    await create(...args);
    throw Object.assign(new Error('response lost'), { code: 'EGITLABNETWORK' });
  };
  const item = fixture.enqueue('a', 'new summary');
  await assert.rejects(fixture.publisher().publishSummary(item), { code: 'EGITLABNETWORK' });
  assert.deepEqual(await fixture.publisher().publishSummary(item), { remoteId: '1' });
  assert.equal(fixture.notes.length, 1);
});
