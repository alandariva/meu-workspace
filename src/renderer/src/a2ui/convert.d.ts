// Converters between the app's approval/question requests and A2UI v1.0 surfaces.
export function questionsToA2UI(opts: { surfaceId: string; title?: string | null; questions: any[]; submitLabel?: string; cancelLabel?: string | null }): any[];
export function answersFromAction(action: any, questions: any[]): Record<string, string[]> | null;
export function permissionToA2UI(p: any): any[];
export function responseFromAction(p: any, action: any): { decision: string; answers?: Record<string, string[]>; values?: Record<string, any> } | null;
export function schemaToA2UI(schema: any, opts: { surfaceId: string; title?: string; submitLabel?: string; cancelLabel?: string }): any[];
export function valuesFromAction(action: any, schema: any): Record<string, any> | null;
export function toIdentifier(s: string): string;
export function surfaceIdFor(s: string): string;
