/**
 * 总览视图 —— 主组件（数据在 hooks/useOverviewData，各分区在 ./sections，原子在 ./Card 等）。
 */
import { useOverviewData } from "../../hooks/useOverviewData"
import { NetworkProxyNotice } from "./NetworkProxyNotice"
import {
  AccountsSection,
  AlertsSection,
  CheckinSection,
  CreditsSection,
  GatewaySection,
  ModelsSection,
  TrendSection,
  UsageSection,
} from "./sections"
import styles from "./index.module.less"

function SkeletonCards({ count }: { count: number }) {
  return (
    <div className={styles.skeletonCards} aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className={styles.skeletonCard}>
          <i />
          <b />
          <i />
        </div>
      ))}
    </div>
  )
}

function OverviewSkeleton() {
  return (
    <div className={styles.skeleton} role="status" aria-label="总览加载状态">
      <span className={styles.skeletonLabel}>正在加载总览…</span>
      <div className={styles.metrics}>
        {[0, 1].map((index) => (
          <div key={index} className={styles.skeletonSection}>
            <SkeletonCards count={6} />
          </div>
        ))}
      </div>
      <div className={styles.skeletonSection}>
        <SkeletonCards count={2} />
      </div>
      <div className={styles.skeletonSection}>
        <SkeletonCards count={3} />
      </div>
      <div className={styles.skeletonSection}>
        <SkeletonCards count={4} />
      </div>
    </div>
  )
}

export default function Overview({ active = true }: { active?: boolean }) {
  const { snapshot, summary, error, busy, refreshing, refresh } = useOverviewData(active)

  return (
    <section className="c2a-view" id="c2a-view-overview" data-view="overview" aria-labelledby="c2a-overview-title">
      <div className="c2a-page" data-c2a-page="overview">
        <div className="c2a-page-head">
          <div>
            <h1 className="c2a-page-title" id="c2a-overview-title">
              总览
            </h1>
            <p className="c2a-page-sub">{summary}</p>
          </div>
          <div className="c2a-page-actions">
            {snapshot && refreshing ? (
              <span className={styles.refreshing}>
                <i aria-hidden="true" />
                后台刷新中
              </span>
            ) : null}
            <button
              type="button"
              className="c2a-btn"
              title="重新读取全部数据（余额会绕过 5 分钟缓存）。"
              onClick={refresh}
              disabled={busy}
              aria-busy={busy}
            >
              {busy ? "正在刷新…" : "刷新"}
            </button>
          </div>
        </div>
        <div className={styles.body}>
          <NetworkProxyNotice active={active} />
          {snapshot ? (
            <>
              <div className={styles.metrics}>
                <GatewaySection data={snapshot} />
                <UsageSection data={snapshot} />
              </div>
              <div className={styles.full}>
                <AlertsSection data={snapshot} />
              </div>
              <TrendSection data={snapshot} />
              <AccountsSection data={snapshot} />
              <CreditsSection data={snapshot} />
              <ModelsSection data={snapshot} />
              <div className={styles.full}>
                <CheckinSection data={snapshot} />
              </div>
            </>
          ) : error ? (
            <div className={styles.empty} role="alert">
              加载失败：{error}
            </div>
          ) : (
            <OverviewSkeleton />
          )}
        </div>
      </div>
    </section>
  )
}
