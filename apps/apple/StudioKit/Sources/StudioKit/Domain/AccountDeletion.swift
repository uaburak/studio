import Foundation

/// "Hesabımı sil" (App Store / KVKK; `POST /api/auth/account/delete`): the words of the one flow
/// every role shares, on the customer's Hesap screen and in Ayarlar → Hesap of the owner and
/// Admins. The server checks the password (401), keeps the last enabled owner (409) and counts
/// wrong passwords like sign-in (429).
public enum AccountDeletion {
    public static let rowTitle = "Hesabımı sil"
    public static let confirmTitle = "Hesabın silinsin mi?"
    public static let confirmMessage = "Bu geri alınamaz. Onaylamak için parolanı yaz."

    public static let wrongPassword = "Parola hatalı."
    /// `409`: Studio always keeps one owner.
    public static let lastOwner =
        "Tek sahip hesabı silinemez: Studio'nun her zaman bir sahibi olmalı. Önce başka bir sahip hesabı ekle, sonra bu hesabı silebilirsin."
    public static let tooManyTries = "Çok fazla hatalı parola denendi. Birkaç dakika sonra yeniden dene."

    /// The note under the row: what goes and what stays.
    public static func footer(for surface: AppSurface) -> String {
        switch surface {
        case .owner:
            "Hesabın ve oturumların kalıcı olarak silinir. Studio'nun tek sahibiysen önce başka bir sahip hesabı eklemelisin."
        case .admin, .client:
            "Hesabın, oturumların ve marka bağlantıların kalıcı olarak silinir. Bıraktığın notlar ve onaylar markanın kaydında kalır."
        }
    }

    /// What to say when the deletion failed; nil: the screen's usual message for `error`.
    public static func failureMessage(for error: any Error) -> String? {
        let api = StudioAPIError.from(error)
        if api.isSessionRejected { return wrongPassword }
        switch api.code {
        case .conflict: return lastOwner
        case .rateLimited: return tooManyTries
        default: return nil
        }
    }
}
