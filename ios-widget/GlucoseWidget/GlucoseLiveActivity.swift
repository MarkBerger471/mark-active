import ActivityKit
import WidgetKit
import SwiftUI
import Charts
import AppIntents

// The live glucose view for the lock screen + Dynamic Island. Its ContentState
// (in Shared/GlucoseActivityAttributes.swift) must match the `content-state`
// the server pushes (see /api/live-activity/push).

// Refresh button: asks the server to push the newest reading to this activity.
struct ForcePushIntent: AppIntent {
    static var title: LocalizedStringResource = "Refresh glucose"
    func perform() async throws -> some IntentResult {
        // force=1 → push even if the server already sent this reading.
        let sep = GlanceConfig.keyQuery.isEmpty ? "?" : "&"
        if let url = URL(string: GlanceConfig.forcePushURL.absoluteString + sep + "force=1") {
            _ = try? await URLSession.shared.data(from: url)
        }
        return .result()
    }
}

private func liveZone(_ v: Double) -> Color {
    if v < 80 { return .red }
    if v <= 120 { return .green }
    if v <= 160 { return .orange }
    return .red
}

private struct LiveChart: View {
    let history: [GlucoseActivityAttributes.ContentState.HistItem]
    var showAxes: Bool = false   // full scale (lock banner) vs compact (Dynamic Island)
    var body: some View {
        Chart {
            RectangleMark(yStart: .value("lo", 80.0), yEnd: .value("hi", 120.0))
                .foregroundStyle(.green.opacity(0.12))
            // per-segment line coloured by glucose zone (matches the app)
            ForEach(Array(history.enumerated()), id: \.offset) { idx, p in
                if idx > 0 {
                    let prev = history[idx - 1]
                    let c = liveZone((prev.v + p.v) / 2)
                    LineMark(x: .value("t", prev.date), y: .value("g", prev.v), series: .value("s", idx))
                        .foregroundStyle(c).lineStyle(.init(lineWidth: 2.2, lineCap: .round))
                    LineMark(x: .value("t", p.date), y: .value("g", p.v), series: .value("s", idx))
                        .foregroundStyle(c).lineStyle(.init(lineWidth: 2.2, lineCap: .round))
                }
            }
        }
        .chartLegend(.hidden)
        .chartYScale(domain: 40...300)
        .chartYAxis {
            if showAxes {
                AxisMarks(position: .trailing, values: [80.0, 160.0, 240.0]) {
                    AxisGridLine().foregroundStyle(.white.opacity(0.12))
                    AxisValueLabel().foregroundStyle(.white.opacity(0.5)).font(.system(size: 9, weight: .medium))
                }
            }
        }
        .chartXAxis {
            if showAxes {
                AxisMarks(values: .stride(by: .hour, count: 1)) {
                    AxisGridLine().foregroundStyle(.white.opacity(0.06))
                    AxisValueLabel(format: .dateTime.hour(), anchor: .top)
                        .foregroundStyle(.white.opacity(0.45)).font(.system(size: 9, weight: .medium))
                }
            } else {
                AxisMarks { _ in }
            }
        }
    }
}

struct GlucoseLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: GlucoseActivityAttributes.self) { context in
            // Lock-screen banner. `context.isStale` flips at the pushed stale-date
            // (reading time + 7 min) with no push needed — so if updates stop
            // arriving, the number greys out instead of posing as current.
            let s = context.state
            let stale = context.isStale || !s.hasReading
            let tint: Color = stale ? .gray : s.color
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        Text(s.valueText)
                            .font(.system(size: 42, weight: .black, design: .rounded))
                            .foregroundStyle(tint).shadow(color: tint.opacity(stale ? 0 : 0.5), radius: 6)
                        Text(s.trend).font(.title2.weight(.bold)).foregroundStyle(tint)
                        if s.hasReading {
                            AgeLabel(since: s.readingDate).font(.caption)
                                .foregroundStyle(stale ? .red : .secondary)
                                .frame(width: 40, alignment: .leading)
                        }
                    }
                    if stale && s.hasReading {
                        Label("No recent reading", systemImage: "exclamationmark.triangle.fill")
                            .font(.caption2.weight(.semibold)).foregroundStyle(.red)
                    }
                    if s.iob > 0 { Text(s.iobLine).font(.caption2.weight(.medium)).foregroundStyle(.cyan) }
                    if let md = s.mealDetail { Text(md).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
                }
                Spacer(minLength: 4)
                LiveChart(history: s.history, showAxes: true).frame(width: 150)
                Button(intent: ForcePushIntent()) { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
            }
            .padding(EdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 14))
            .activityBackgroundTint(Color.black.opacity(0.55))
        } dynamicIsland: { context in
            let s = context.state
            let stale = context.isStale || !s.hasReading
            let tint: Color = stale ? .gray : s.color
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 3) {
                        Text(s.valueText).font(.title2).bold().foregroundStyle(tint)
                        Text(s.trend).foregroundStyle(tint)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    VStack(alignment: .trailing, spacing: 1) {
                        if s.hasReading {
                            AgeLabel(since: s.readingDate).font(.caption2)
                                .foregroundStyle(stale ? .red : .secondary)
                                .frame(width: 44, alignment: .trailing)
                        }
                        if s.iob > 0 { Text("IOB \(s.iob, specifier: "%.1f")u").font(.caption2).foregroundStyle(.cyan) }
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    LiveChart(history: s.history).frame(height: 42)
                }
            } compactLeading: {
                Text(s.valueText).bold().foregroundStyle(tint)
            } compactTrailing: {
                Text(stale ? "!" : s.trend).foregroundStyle(stale ? .red : tint)
            } minimal: {
                Text(s.valueText).font(.caption2).bold().foregroundStyle(tint)
            }
        }
    }
}
