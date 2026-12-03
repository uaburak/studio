import StudioKit
import UIKit

/// "Hesabımı sil" (App Store / KVKK): the password alert and the request, one flow for every role:
/// the customer's Hesap screen and Ayarlar → Hesap of the owner and Admins. The words are
/// `AccountDeletion`'s (StudioKit); a refusal is said in Turkish (wrong password, the only owner,
/// too many tries), anything else in the screen's own words (`describe`). After a deletion the app
/// shows the sign-in (`IOSAppModel.accountDeleted`).
@MainActor
enum AccountDeletionPrompt {
    /// Ask for the password, then `delete` with it.
    static func present(
        on controller: UIViewController,
        describe: @escaping @MainActor (any Error) -> String,
        delete: @escaping @MainActor (String) async throws -> Void
    ) {
        let alert = makeAlert { [weak controller] password in
            Task {
                do {
                    try await delete(password)
                } catch {
                    controller?.presentError(AccountDeletion.failureMessage(for: error) ?? describe(error))
                }
            }
        }
        controller.present(alert, animated: true)
    }

    /// The alert: a password field, "Vazgeç" and the red "Hesabımı sil" (an empty password does
    /// nothing).
    static func makeAlert(onDelete: @escaping @MainActor (String) -> Void) -> UIAlertController {
        let alert = UIAlertController(title: AccountDeletion.confirmTitle, message: AccountDeletion.confirmMessage, preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = "Parola"
            field.isSecureTextEntry = true
            field.textContentType = .password
        }
        alert.addAction(UIAlertAction(title: "Vazgeç", style: .cancel))
        alert.addAction(UIAlertAction(title: AccountDeletion.rowTitle, style: .destructive) { [weak alert] _ in
            guard let password = alert?.textFields?.first?.text, !password.isEmpty else { return }
            onDelete(password)
        })
        return alert
    }
}
