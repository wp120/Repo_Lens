import { useCallback, useEffect, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { Icon } from "../components/Icon";
import { overviewService } from "../services/overviewService";
import type { IngestionLimits, OverviewStats } from "../types/app";

interface OverviewContext {
  onAddRepository: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${round(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function limitRows(limits: IngestionLimits): Array<{ label: string; value: string }> {
  return [
    {
      label: "Lifetime ingestion limit",
      value: `${limits.lifetimeIngestionsPerUser} new branch ingestions`,
    },
    {
      label: "Max repository size",
      value: formatBytes(limits.repositorySizeKb * 1024),
    },
    { label: "Max indexable files", value: limits.indexableFileCount.toLocaleString() },
    {
      label: "Max indexable source size",
      value: formatBytes(limits.indexableSourceBytes),
    },
    { label: "Max file size", value: formatBytes(limits.maxFileSizeBytes) },
    {
      label: "Chunk size",
      value: `${limits.minChunkChars}–${limits.maxChunkChars} chars (target ${limits.targetChunkChars})`,
    },
    { label: "Max tokens per chunk", value: limits.maxTokensPerChunk.toLocaleString() },
    { label: "Chunk overlap", value: `${limits.chunkOverlapLines} lines` },
    { label: "Embedding batch size", value: `${limits.embeddingBatchSize} chunks` },
  ];
}

export function OverviewPage() {
  const { onAddRepository } = useOutletContext<OverviewContext>();
  const [stats, setStats] = useState<OverviewStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    try {
      const data = await overviewService.getStats();
      setStats(data);
      setError("");
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "Could not load overview stats.",
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const usagePercent = stats
    ? Math.min(
        100,
        Math.round((stats.usage.ingestionsUsed / Math.max(1, stats.usage.ingestionLimit)) * 100),
      )
    : 0;

  return (
    <section className="overview-page">
      <div className="overview-header">
        <div>
          <p className="eyebrow">OVERVIEW</p>
          <h1>Your workspace at a glance</h1>
          <p className="overview-subtitle">
            Repositories you can start conversations with, plus your indexing quota and limits.
          </p>
        </div>
        <div className="overview-actions">
          <button
            className="button-secondary"
            disabled={refreshing || loading}
            onClick={() => void load(true)}
            type="button"
          >
            <Icon name="refresh" />
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
          <button className="button-primary" onClick={onAddRepository} type="button">
            <Icon name="add" />
            Add repository
          </button>
        </div>
      </div>

      {error && (
        <div className="overview-error" role="alert">
          <span>Overview stats could not be loaded: {error}</span>
          <button className="text-button" onClick={() => void load()} type="button">
            Retry
          </button>
        </div>
      )}

      {loading && !stats ? (
        <div className="overview-loading" role="status">
          <span className="spinner" />
          <span>Loading your overview…</span>
        </div>
      ) : (
        stats && (
          <>
            <div className="overview-stats-grid">
              <div className="overview-stat-card overview-stat-primary">
                <span className="overview-stat-label">Repositories you can chat with</span>
                <strong>{stats.repositories.total}</strong>
                <span className="overview-stat-caption">Indexed and ready for conversations</span>
              </div>
              <div className="overview-stat-card">
                <span className="overview-stat-label">Private repositories</span>
                <strong>{stats.repositories.private}</strong>
                <span className="overview-stat-caption">Visible via your GitHub App access</span>
              </div>
              <div className="overview-stat-card">
                <span className="overview-stat-label">Public repositories</span>
                <strong>{stats.repositories.public}</strong>
                <span className="overview-stat-caption">Publicly visible on GitHub</span>
              </div>
            </div>

            {stats.repositories.unknown > 0 && (
              <p className="overview-note" role="status">
                {stats.repositories.unknown} repo
                {stats.repositories.unknown === 1 ? "" : "s"} could not be checked against
                GitHub right now (rate limit or network issue). Refresh to try again.
              </p>
            )}

            <div className="overview-detail-grid">
              <div className="overview-card">
                <div className="overview-card-heading">
                  <h2>Lifetime ingestion quota</h2>
                  <span
                    className={`overview-quota-badge ${
                      stats.usage.ingestionsRemaining === 0 ? "overview-quota-full" : ""
                    }`}
                  >
                    {stats.usage.ingestionsRemaining} remaining
                  </span>
                </div>
                <p className="overview-quota-value">
                  <strong>{stats.usage.ingestionsUsed}</strong> / {stats.usage.ingestionLimit}{" "}
                  <span>branch ingestions used</span>
                </p>
                <div
                  aria-label={`${stats.usage.ingestionsUsed} of ${stats.usage.ingestionLimit} ingestions used`}
                  className="overview-progress"
                  role="progressbar"
                  aria-valuenow={stats.usage.ingestionsUsed}
                  aria-valuemin={0}
                  aria-valuemax={stats.usage.ingestionLimit}
                >
                  <span style={{ width: `${usagePercent}%` }} />
                </div>
                <p className="overview-card-hint">
                  New branches count once toward your lifetime limit. Re-ingesting an
                  existing branch does not use additional quota.
                </p>
              </div>

              <div className="overview-card">
                <div className="overview-card-heading">
                  <h2>Workspace activity</h2>
                </div>
                <div className="overview-mini-stats">
                  <div>
                    <strong>{stats.usage.readyBranches}</strong>
                    <span>Ready branches</span>
                  </div>
                  <div>
                    <strong>{stats.usage.conversations}</strong>
                    <span>Conversations</span>
                  </div>
                </div>
                <p className="overview-card-hint">
                  Select a repository in the sidebar to start or continue a conversation.
                </p>
              </div>
            </div>

            <div className="overview-card">
              <div className="overview-card-heading">
                <h2>Quotas &amp; limits</h2>
                <span className="overview-card-tag">Per user</span>
              </div>
              <dl className="overview-limits">
                {limitRows(stats.limits).map((row) => (
                  <div className="overview-limit-row" key={row.label}>
                    <dt>{row.label}</dt>
                    <dd>{row.value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </>
        )
      )}
    </section>
  );
}
