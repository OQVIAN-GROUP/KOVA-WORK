import test from 'node:test';
import assert from 'node:assert/strict';
import { gatewaySettings, isGatewayConfig } from '../src/gateway.ts';

test('gateway settings keep sender access explicit and token values out of configuration', () => {
  const fields = new FormData();
  fields.set('workspaceId', 'personal');
  fields.set('vaultKeyRef', 'gateway_slack_token');
  fields.set('token', 'do-not-serialize');
  fields.set('permissionMode', 'ask');
  const config = gatewaySettings('slack', undefined, fields);
  assert.ok(isGatewayConfig(config));
  assert.equal(config.enabled, false);
  assert.deepEqual(config.allowedSenders, []);
  assert.equal(JSON.stringify(config).includes('do-not-serialize'), false);
  fields.set('senders', ' U123, U123, U458 ');
  const edited = gatewaySettings('slack', { ...config, enabled: true }, fields);
  assert.equal(edited.enabled, true);
  assert.deepEqual(edited.allowedSenders, ['U123', 'U458']);
  fields.set('senders', 'U*');
  assert.throws(() => gatewaySettings('slack', config, fields), /wildcards/);
});
