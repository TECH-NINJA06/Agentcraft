from datetime import datetime
from typing import Literal
from uuid import UUID
from pydantic import BaseModel, Field


class GitHubAuthIn(BaseModel):
    code: str
    email: str | None = None


class TeamCreateIn(BaseModel):
    name: str = Field(min_length=2, max_length=64)


class AgentCreateIn(BaseModel):
    team_id: str
    name: str = Field(min_length=2, max_length=64)
    division: Literal["open", "sealed"] = "open"
    mc_uuid: UUID | None = None
    image_ref: str | None = None
    model_declared: str | None = None


class AgentPatchIn(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=64)
    division: Literal["open", "sealed"] | None = None
    mc_uuid: UUID | None = None
    image_ref: str | None = None
    model_declared: str | None = None


class TournamentCreateIn(BaseModel):
    name: str
    version: str = "1.21.11"
    seed: str
    rules_json: dict = Field(default_factory=dict)
    starts_at: datetime | None = None
    max_duration_hours: int = 72
    # Groups tournaments for the season leaderboard (GET /v1/leaderboard?season=), e.g. "S1".
    season: str | None = Field(default=None, max_length=40)


class TournamentEntryIn(BaseModel):
    agent_id: str


class DisputeCreateIn(BaseModel):
    reason: str = Field(min_length=5, max_length=1000)


class AdminMatchCreateIn(BaseModel):
    tournament_id: str
    agent_ids: list[str] = Field(min_length=1, max_length=64)


class AdminDisputeResolveIn(BaseModel):
    status: Literal["resolved", "rejected"]
    resolution: str