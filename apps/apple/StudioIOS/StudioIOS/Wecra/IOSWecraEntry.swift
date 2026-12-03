import StudioKit
import UIKit

/// Where the app opens Wecra's canvas: the post detail's "Tuvalde düzenle" (owner and Admin; a
/// customer's post page never gets it), for a version saved on the canvas (a Wecra document).
extension IOSAppModel {
    /// The canvas drafts of this account (per server + account + role, as the caches).
    var canvasDrafts: CanvasDraftStore? {
        guard let scope = settings.cacheScope,
              let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        return CanvasDraftStore(directory: CanvasDraftStore.directory(in: support, scope: scope))
    }

    /// The phone can open this version on Wecra's canvas (the build has Wecra, the account is not a
    /// customer, the version is a Wecra document).
    func canEditOnCanvas(_ version: ContentVersion?) -> Bool {
        guard WecraWebHost.isAvailable, !surface.isClient, !isSample, let version else { return false }
        return version.editorDocument?.kind == "wecra"
    }
}

extension PostEditSession {
    /// Why the canvas opens read only now (the Mac's rule, CanvasEditLock).
    func canvasLock(unlocked: Bool = false) -> CanvasEditLock? {
        CanvasEditLock.of(
            status: content.status,
            shownVersion: activeVersion?.version,
            currentVersion: content.currentVersion?.version,
            busy: activity.changesVersion || revisionJobId != nil,
            busyMessage: activity.changesVersion ? "\(activity.message); bitince tuval yeni sürümle açılır." : nil,
            unlocked: unlocked
        )
    }
}
