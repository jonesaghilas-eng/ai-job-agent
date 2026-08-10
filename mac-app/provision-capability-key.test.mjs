import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';

process.env.NEXUS_KEYCHAIN_SERVICE = 'com.nexus.desktop.test';
process.env.NEXUS_KEYCHAIN_PATH = '/tmp/test.keychain';

const mod = await import(`./provision-capability-key.mjs?v=${Date.now()}`);

function makeMockSpawn() {
  let lastCall = null;
  const fn = (cmd, args) => {
    const stdinChunks = [];
    const stdout = new Readable({ read() {} });
    const stderr = new Readable({ read() {} });
    const stdin = new Writable({
      write(chunk, _encoding, cb) {
        stdinChunks.push(chunk.toString());
        cb();
      },
      final(cb) {
        cb();
      },
    });

    const child = {
      stdin,
      stdout,
      stderr,
      on: (event, fn) => {
        if (event === 'close') {
          setImmediate(() => {
            lastCall = { cmd, args, stdin: stdinChunks.join('') };
            fn(0);
          });
        }
      },
    };

    return child;
  };
  fn.getLastCall = () => lastCall;
  return fn;
}

test('writeKeychain runs security in interactive mode and writes the command to stdin', async () => {
  const secret = 'super-sensitive-key-material';
  const spawn = makeMockSpawn();

  await mod.writeKeychain('NEXUS_CAPABILITY_PRIVATE_KEY', secret, { spawn });

  const call = spawn.getLastCall();
  assert.ok(call, 'spawn was called');
  assert.equal(call.cmd, '/usr/bin/security');
  assert.deepEqual(call.args, ['-i'], 'security must be run in interactive mode with no keychain args');
  assert.ok(!call.args.includes(secret), 'secret must not appear in security argv');
  assert.ok(!call.args.includes('-w'), 'the -w flag must not be in argv; the command goes to stdin');
  assert.ok(call.stdin.includes('add-generic-password'), 'stdin must contain the add-generic-password command');
  assert.ok(call.stdin.includes('-s com.nexus.desktop.test'), 'stdin must contain the service');
  assert.ok(call.stdin.includes('-a NEXUS_CAPABILITY_PRIVATE_KEY'), 'stdin must contain the account');
  assert.ok(call.stdin.includes(`-w ${secret}`), 'secret must be passed in the stdin command');
  assert.ok(call.stdin.includes('/tmp/test.keychain'), 'keychain path must be in the stdin command');
});
