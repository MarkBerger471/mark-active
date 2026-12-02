import UIKit
import Capacitor
import ActivityKit
import SwiftUI
import WidgetKit

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    // Live Activity bookkeeping (see the extension below).
    private var observedActivityIDs = Set<String>()
    private var liveObserversStarted = false

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Phase 2: register for remote notifications so the server can send a
        // silent background push that wakes us to refresh widgets.
        application.registerForRemoteNotifications()
        // Must run at launch (not only on foreground): when the server starts a
        // Live Activity by push, iOS launches us in the BACKGROUND to collect the
        // new activity's update token.
        observeLiveActivityPush()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { await registerDeviceToken(token) }
    }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {}

    // Silent (content-available) push → refresh the shared cache + reload widgets.
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        refreshSharedGlucose { completionHandler($0) }
    }

    func applicationWillResignActive(_ application: UIApplication) {}
    func applicationDidEnterBackground(_ application: UIApplication) {}
    func applicationWillEnterForeground(_ application: UIApplication) {}

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Ensure the glucose Live Activity is running (starts it on first launch,
        // keeps the existing one otherwise) and register its push token so the
        // server can update it in the background.
        startGlucoseActivity()
        // Refresh the shared App Group cache from the server and reload the
        // widgets, so home/lock widgets sync to the same latest reading.
        refreshSharedGlucose()
    }

    func applicationWillTerminate(_ application: UIApplication) {}

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }
}

// MARK: - Glucose Live Activity

extension AppDelegate {
    func startGlucoseActivity() {
        guard #available(iOS 16.2, *) else { return }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

        // `activities` also lists ENDED ones: after iOS's 8h limit the activity
        // stays on the lock screen (frozen) for up to 4 more hours. Treating that
        // as "already running" is what left a dead number on the lock screen even
        // after opening the app. Keep one live activity, clear everything else.
        let all = Activity<GlucoseActivityAttributes>.activities
        let live = all.filter { $0.activityState == .active || $0.activityState == .stale }
        let extra = all.filter { a in !live.contains(where: { $0.id == a.id }) } + live.dropFirst()
        for a in extra { Task { await a.end(nil, dismissalPolicy: .immediate) } }

        if let existing = live.first {
            observeToken(existing)
            // Re-post the token on every foreground (self-heals a lost server
            // record) — which also triggers an immediate push of the latest reading.
            if let data = existing.pushToken { Task { await registerToken(hex(data)) } }
            return
        }
        let initial = GlucoseActivityAttributes.ContentState(
            value: 0, mmol: 0, trend: "→",
            epoch: Date().timeIntervalSince1970 * 1000, iob: 0, diaHours: 4, lastDose: nil, history: [])
        do {
            let activity = try Activity.request(
                attributes: GlucoseActivityAttributes(),
                content: .init(state: initial, staleDate: nil),
                pushType: .token)
            observeToken(activity)
        } catch {
            NSLog("Live Activity start failed: \(error.localizedDescription)")
        }
    }

    // Push-to-start (iOS 17.2+): hand the server a token it can use to START a
    // Live Activity remotely, so it can replace the activity before iOS's 8h
    // limit / after it dies — without the app being opened.
    func observeLiveActivityPush() {
        guard #available(iOS 17.2, *) else { return }
        guard !liveObserversStarted else { return }
        liveObserversStarted = true
        Task {
            for await data in Activity<GlucoseActivityAttributes>.pushToStartTokenUpdates {
                await postTokens(["startToken": hex(data)])
            }
        }
        Task {
            // Fires for every newly started activity, including push-started ones.
            for await activity in Activity<GlucoseActivityAttributes>.activityUpdates {
                // A new activity replaces the ones we were already tracking.
                if !observedActivityIDs.contains(activity.id) {
                    for old in Activity<GlucoseActivityAttributes>.activities
                    where old.id != activity.id && observedActivityIDs.contains(old.id) {
                        await old.end(nil, dismissalPolicy: .immediate)
                    }
                }
                observeToken(activity)
            }
        }
    }

    @available(iOS 16.2, *)
    private func observeToken(_ activity: Activity<GlucoseActivityAttributes>) {
        guard observedActivityIDs.insert(activity.id).inserted else { return }
        Task {
            for await tokenData in activity.pushTokenUpdates {
                await registerToken(hex(tokenData))
            }
        }
    }

    private func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

    private func postTokens(_ body: [String: String]) async {
        guard let url = URL(string: "https://mark-active.netlify.app/api/live-activity/register") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        _ = try? await URLSession.shared.data(for: req)
    }

    private func registerToken(_ token: String) async {
        await postTokens(["updateToken": token])
        // Have the server push the latest reading straight away, so a new or
        // just-foregrounded activity doesn't wait for the next cron minute.
        _ = await fetchData("https://mark-active.netlify.app/api/live-activity/push?force=1")
    }

    // Fetch latest glucose + insulin, write them to the shared App Group cache,
    // and reload the widgets so every surface reads the same reading.
    private func fetchData(_ s: String) async -> Data? {
        guard let url = URL(string: s) else { return nil }
        // Skip URLCache: never hand the widgets an old reading as "fresh".
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        return (try? await URLSession.shared.data(for: req))?.0
    }

    private func refreshSharedGlucose(completion: ((UIBackgroundFetchResult) -> Void)? = nil) {
        let base = "https://mark-active.netlify.app"
        Task {
            async let g = fetchData("\(base)/api/glucose")
            async let i = fetchData("\(base)/api/insulin-summary")
            let (gData, iData) = await (g, i)
            if let store = UserDefaults(suiteName: "group.com.markberger.markactive") {
                if let gData { store.set(gData, forKey: "glucoseJSON") }
                if let iData { store.set(iData, forKey: "insulinJSON") }
                store.set(Date().timeIntervalSince1970, forKey: "cachedAt")
            }
            WidgetCenter.shared.reloadAllTimelines()
            completion?(gData != nil ? .newData : .noData)
        }
    }

    private func registerDeviceToken(_ token: String) async {
        guard let url = URL(string: "https://mark-active.netlify.app/api/device/register") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["token": token])
        _ = try? await URLSession.shared.data(for: req)
    }
}

// App-target copy of the Live Activity attributes (the widget target has its own
// copy in GlucoseActivityAttributes.swift). Keep the two IDENTICAL — the STORED
// properties must match the `content-state` the server pushes.
struct GlucoseActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable {
        var value: Double
        var mmol: Double
        var trend: String
        var epoch: Double
        var iob: Double
        var diaHours: Double
        var lastDose: DoseState?
        var history: [HistItem]

        enum CodingKeys: String, CodingKey { case value, mmol, trend, epoch, iob, diaHours, lastDose, history }
        init(from d: Decoder) throws {
            let c = try d.container(keyedBy: CodingKeys.self)
            value = try c.decodeIfPresent(Double.self, forKey: .value) ?? 0
            mmol = try c.decodeIfPresent(Double.self, forKey: .mmol) ?? 0
            trend = try c.decodeIfPresent(String.self, forKey: .trend) ?? "→"
            epoch = try c.decodeIfPresent(Double.self, forKey: .epoch) ?? (Date().timeIntervalSince1970 * 1000)
            iob = try c.decodeIfPresent(Double.self, forKey: .iob) ?? 0
            diaHours = try c.decodeIfPresent(Double.self, forKey: .diaHours) ?? 4
            lastDose = try c.decodeIfPresent(DoseState.self, forKey: .lastDose)
            history = try c.decodeIfPresent([HistItem].self, forKey: .history) ?? []
        }
        init(value: Double, mmol: Double, trend: String, epoch: Double, iob: Double,
             diaHours: Double, lastDose: DoseState?, history: [HistItem]) {
            self.value = value; self.mmol = mmol; self.trend = trend; self.epoch = epoch
            self.iob = iob; self.diaHours = diaHours; self.lastDose = lastDose; self.history = history
        }

        struct DoseState: Codable, Hashable {
            var units: Double
            var meal: String
            var carbs: Double?
            var glucoseBefore: Double?
            var timestamp: String
        }
        struct HistItem: Codable, Hashable, Identifiable {
            var v: Double; var t: Double
            var id: Double { t }
            var date: Date { Date(timeIntervalSince1970: t / 1000) }
        }
    }
    var name: String = "glucose"
}
