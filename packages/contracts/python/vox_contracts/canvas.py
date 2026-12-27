from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from .common import CanvasNodeType


class XYPosition(BaseModel):
    x: float
    y: float


class CanvasViewport(BaseModel):
    x: float = 0.0
    y: float = 0.0
    zoom: float = Field(default=1.0, gt=0.0)


class CanvasNode(BaseModel):
    id: str
    type: CanvasNodeType
    position: XYPosition
    data: dict[str, Any] = Field(default_factory=dict)
    parent_id: str | None = None
    generated_by: Literal["ai_agent", "human"] = "human"
    locked: bool = False


class CanvasEdge(BaseModel):
    id: str
    source: str
    target: str
    source_handle: str | None = None
    target_handle: str | None = None
    label: str | None = None
    animated: bool = False


class CanvasGraph(BaseModel):
    episode_id: str
    nodes: list[CanvasNode] = Field(default_factory=list)
    edges: list[CanvasEdge] = Field(default_factory=list)
    viewport: CanvasViewport = Field(default_factory=CanvasViewport)
