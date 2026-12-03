export interface PermissionRequest {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always: string[];
  responses?: PermissionResponse[];
  tool?: {
    messageID: string;
    callID: string;
  };
}

export type PermissionResponse = 'once' | 'always' | 'reject';
