import Foundation

/// Why the canvas is read only on the phone — the Mac's rule word for word
/// (apps/desktop/src/renderer/features/post-editor/edit-lock.ts, E3): published and publishing
/// always; while something may make a version (an AI run, a render, a restore); an older version
/// than the current one; approved or scheduled until "Düzenle" is confirmed (a new version
/// takes the approval away). nil: the canvas can be edited.
public struct CanvasEditLock: Equatable, Sendable {
    public enum Kind: String, Sendable {
        case published, publishing, busy, oldVersion, approval
    }

    public var kind: Kind
    public var message: String

    /// Only the approval lock can be lifted on the phone ("Düzenle" — the approval goes with
    /// the next version).
    public var canUnlock: Bool { kind == .approval }

    public static func of(
        status: ContentStatus,
        shownVersion: Int?,
        currentVersion: Int?,
        busy: Bool,
        busyMessage: String? = nil,
        unlocked: Bool
    ) -> CanvasEditLock? {
        if status == .published {
            return .init(kind: .published, message: "Yayınlandı; tuval yalnızca görüntülenir. Değiştirmek için kopyasını oluştur.")
        }
        if status == .publishing {
            return .init(kind: .publishing, message: "Şu an yayınlanıyor; bu sırada düzenlenemez.")
        }
        if busy {
            return .init(kind: .busy, message: busyMessage ?? "AI düzenliyor; bitince tuval yeni sürümle açılır.")
        }
        if let shownVersion, let currentVersion, shownVersion != currentVersion {
            return .init(kind: .oldVersion, message: "Eski bir sürüme (v\(shownVersion)) bakıyorsun; düzenlenmez.")
        }
        if (status == .approved || status == .scheduled), !unlocked {
            return .init(kind: .approval,
                         message: status == .scheduled ? "Zamanlanmış post; tuval kilitli." : "Onaylı post; tuval kilitli.")
        }
        return nil
    }

    /// What "Düzenle" says before it lifts the approval lock (the Mac's `unlockWarning`, for the
    /// phone): `schedules` are the scheduled targets that go with the approval.
    public static func unlockWarning(status: ContentStatus, schedules: [String] = []) -> String {
        let approval = "Değişiklikler bu iPhone'da taslak olarak tutulur; bir sürüm kaydedildiğinde (Kaydet ya da değişiklikle tuvali kapatınca) onay kalkar ve post yeniden onay ister."
        guard status == .scheduled, !schedules.isEmpty else { return approval }
        return "\(approval) Şu zamanlamalar da iptal edilir: \(schedules.joined(separator: "; "))."
    }
}
