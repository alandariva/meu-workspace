// A2UI v1.0 renderer (plain DOM). Mount it inside a React component through a ref.
export interface A2uiAction {
  name: string; surfaceId: string; sourceComponentId: string; timestamp: string;
  context: Record<string, any>; userMessage?: string; dataModel?: any;
}
export interface A2uiError { code: string; surfaceId?: string; path?: string; message: string; componentId?: string }
export interface SurfaceHost {
  process(messages: any[] | any | string): void;
  setReadOnly(readOnly: boolean): void;
  getDataModel(surfaceId?: string): any;
  surfaces(): string[];
  dispose(): void;
}
export function createSurfaceHost(container: HTMLElement, opts?: { onAction?: (a: A2uiAction) => void; onError?: (e: A2uiError) => void }): SurfaceHost;
