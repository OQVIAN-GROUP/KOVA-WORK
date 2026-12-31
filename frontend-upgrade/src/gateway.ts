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
