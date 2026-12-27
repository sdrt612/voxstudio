import type { CanvasNodeType } from "./common";

export interface XYPosition {
  x: number;
  y: number;
}

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasNode {
  id: string;
  type: CanvasNodeType;
  position: XYPosition;
  data: Record<string, unknown>;
  parent_id?: string | null;
  generated_by?: "ai_agent" | "human";
  locked?: boolean;
}

export interface CanvasEdge {
  id: string;
  source: string;
  target: string;
  source_handle: string | null;
  target_handle: string | null;
  label: string | null;
  animated: boolean;
}

export interface CanvasGraph {
  episode_id: string;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  viewport: CanvasViewport;
}
