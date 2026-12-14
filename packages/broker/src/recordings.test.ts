import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Op } from '@devicepool/protocol';
import { describeOp } from './recordings.ts';

test('an action with a missing or malformed point is described, not a crash', () => {
  // As a client may send it: JSON the types do not check.
  const sent: Op = JSON.parse('{"op":"actions","actions":[{"type":"tap","x":0.5,"y":0.5},{"type":"swipe","direction":"up"},{"type":"longPress","point":[0.5,0.25]}]}');
  assert.equal(describeOp(sent), 'Tap at no valid point, Swipe at no valid point to at no valid point, Long press (50%, 25%)');
});
