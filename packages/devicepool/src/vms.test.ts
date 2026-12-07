import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workspaceFrom } from './vms.ts';

test('the workspace flags become one workspace for the agent', () => {
  assert.deepEqual(workspaceFrom({ workspace: 'bison', repo: '/repo', 'bundle-id': 'no.monil.bison', scheme: 'Bison', 'xcode-workspace': 'ios/Bison.xcworkspace', 'native-path': ['ios', 'package.json'] }), {
    name: 'bison',
    repo: '/repo',
    bundleId: 'no.monil.bison',
    scheme: 'Bison',
    xcodeWorkspace: 'ios/Bison.xcworkspace',
    nativePaths: ['ios', 'package.json'],
  });
  assert.equal(workspaceFrom({}), undefined);
});

test('workspace flags without --workspace, or --workspace without its paths, are usage errors', () => {
  assert.throws(() => workspaceFrom({ repo: '/repo' }), /--repo is for a workspace agent/);
  assert.throws(() => workspaceFrom({ workspace: 'bison', repo: '/repo' }), /--workspace needs --repo PATH --bundle-id ID/);
});
