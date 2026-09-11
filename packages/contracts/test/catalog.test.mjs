import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const events = JSON.parse(readFileSync(new URL('../events.json', import.meta.url)));
const states = JSON.parse(readFileSync(new URL('../states.json', import.meta.url)));

test('каталог содержит все event_type из ТЗ §34', () => {
  const required = ['FACE_MISSING','MULTIPLE_FACES','IDENTITY_MISMATCH','HEAD_AWAY','GAZE_AWAY','PHONE_DETECTED','BOOK_PAPER_DETECTED','VOICE_ACTIVITY','MULTIPLE_SPEAKERS','TAB_HIDDEN','WINDOW_BLUR','FULLSCREEN_EXIT','SCREEN_SHARE_STOP','CAMERA_LOST','MIC_LOST','NETWORK_LOST','PROCTOR_MANUAL'];
  const types = new Set(events.events.map((e) => e.type));
  for (const t of required) assert.ok(types.has(t), `missing ${t}`);
});

test('технические события отделены от academic (ТЗ §15)', () => {
  for (const t of ['CAMERA_LOST', 'MIC_LOST', 'NETWORK_LOST']) {
    assert.equal(events.events.find((e) => e.type === t).category, 'technical');
  }
});

test('lifecycle сессии соответствует ТЗ §35', () => {
  assert.deepEqual(states.session.states, ['CREATED','SYSTEM_CHECK','IDENTITY_CHECK','READY','IN_PROGRESS','TEMP_OFFLINE','SUBMITTING','COMPLETED','TERMINATED']);
  assert.ok(states.session.transitions.IN_PROGRESS.includes('TEMP_OFFLINE'));
  assert.ok(states.session.transitions.TEMP_OFFLINE.includes('IN_PROGRESS'));
});

test('lifecycle инцидента соответствует ТЗ §35', () => {
  assert.ok(states.incident.transitions.NEEDS_REVIEW.includes('CONFIRMED'));
  assert.ok(states.incident.transitions.CONFIRMED.includes('APPEALED'));
  assert.ok(states.incident.transitions.APPEALED.includes('RESOLVED'));
});
