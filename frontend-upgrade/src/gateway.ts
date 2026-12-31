export const GATEWAY_PLATFORMS = ['telegram', 'discord', 'slack', 'whatsapp'] as const;
export type GatewayPlatform = typeof GATEWAY_PLATFORMS[number];

export type GatewayConfig = {
  platform: string;
  enabled: boolean;
  vaultKeyRef: string;
  webhookSecretRef: string | null;
  allowedSenders: string[];
  workspaceId: string;
  repoCwd: string;
  provider: string;
  model: string;
  permissionMode: string;
  accountId: string | null;
};

export type TelegramPollingStatus = {
  running: boolean;
  lastUpdateId: number;
  lastError: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isGatewayConfig(value: unknown): value is GatewayConfig {
  if (!isRecord(value)) return false;
  return typeof value.platform === 'string' &&
    typeof value.enabled === 'boolean' &&
    typeof value.vaultKeyRef === 'string' &&
    (value.webhookSecretRef === null || typeof value.webhookSecretRef === 'string') &&
    Array.isArray(value.allowedSenders) &&
    value.allowedSenders.every((s) => typeof s === 'string') &&
    typeof value.workspaceId === 'string' &&
    typeof value.repoCwd === 'string' &&
    typeof value.provider === 'string' &&
    typeof value.model === 'string' &&
    typeof value.permissionMode === 'string' &&
    (value.accountId === null || typeof value.accountId === 'string');
}

export function parseGatewayConfigList(value: unknown): GatewayConfig[] {
  if (!Array.isArray(value) || !value.every(isGatewayConfig)) {
    throw new Error('The backend returned a malformed gateway configuration list.');
  }
  return value;
}

export function parseTelegramPollingStatus(value: unknown): TelegramPollingStatus {
  if (
    !isRecord(value) ||
    typeof value.running !== 'boolean' ||
    typeof value.lastUpdateId !== 'number' ||
    !Number.isFinite(value.lastUpdateId) ||
    (value.lastError !== null && typeof value.lastError !== 'string')
  ) {
    throw new Error('The backend returned a malformed Telegram polling status.');
  }
  return {
    running: value.running,
    lastUpdateId: value.lastUpdateId,
    lastError: value.lastError,
  };
}

export function gatewayPlatformLabel(platform: string): string {
  const labels: Record<string, string> = {
    telegram: 'Telegram',
    discord: 'Discord',
    slack: 'Slack',
    whatsapp: 'WhatsApp',
  };
  return labels[platform.toLowerCase()] ?? platform;
}

export function gatewaySettings(platform: GatewayPlatform, existing: GatewayConfig | undefined, fields: FormData): GatewayConfig {
  const field = (name: string) => String(fields.get(name) ?? '').trim();
  const allowedSenders = [...new Set(field('senders').split(/[,\n]/).map(id => id.trim()).filter(Boolean))];
  if (allowedSenders.some(id => id.includes('*'))) throw new Error('Enter individual sender IDs without wildcards.');
  return {
    platform, enabled: existing?.enabled ?? false, allowedSenders,
    workspaceId: field('workspaceId'), repoCwd: field('repoCwd'), provider: field('provider'), model: field('model'),
    vaultKeyRef: field('vaultKeyRef'), webhookSecretRef: field('webhookSecretRef') || null,
    permissionMode: field('permissionMode'), accountId: field('accountId') || null,
  };
}
