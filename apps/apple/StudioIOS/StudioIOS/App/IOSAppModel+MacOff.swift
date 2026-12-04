import Foundation
import StudioKit

// The owner on the cloud ("Mac kapalı"): nothing of the Mac's data, two cloud surfaces read live
// (no disk copy is made or read: the owner's cloud connection has no cache scope).

extension IOSAppModel {
    // MARK: Bulut sohbeti

    /// Where the "Mac kapalı" chat's id is kept for the signed-in account.
    private var macOffConversationKey: String? {
        guard let session = settings.accountSession else { return nil }
        return MacOffConversation.defaultsKey(server: session.serverURL, userId: session.userId)
    }

    /// The "Mac kapalı" chat opened on this phone before (nil: none yet).
    var macOffConversationId: EntityID? {
        macOffConversationKey.flatMap { settings.defaults.string(forKey: $0) }
    }

    /// "Bulut sohbeti": the one chat with the cloud's Gemini while the Mac is off. Found again in
    /// the cloud's live list (by the kept id, else its title), else made; the cloud's other
    /// conversations are never listed on the phone.
    func openMacOffConversation() async throws -> EntityID {
        guard surface.isMacOff, let key = macOffConversationKey else {
            throw StudioAPIError.invalidConfiguration("Bulut sohbeti yalnızca Mac'e bağlı değilken açılır.")
        }
        let live = try await conversationService.conversations()
        let conversation: Conversation
        if let found = MacOffConversation.pick(from: live, keptId: settings.defaults.string(forKey: key)) {
            conversation = found
        } else {
            conversation = try await conversationService.createConversation(brandId: nil, title: MacOffConversation.title)
        }
        settings.defaults.set(conversation.id, forKey: key)
        conversationUpdated(conversation)
        return conversation.id
    }

    // MARK: Yayın takvimi

    /// The cloud's pending publishes, read live (`StudioDataService` without a disk copy).
    func loadCloudSchedules(now: Date = Date()) async throws -> [CloudScheduleRow] {
        guard surface.isMacOff else { return [] }
        return try await CloudScheduleList.load(from: dataService, now: now)
    }

    /// "Tarihi değiştir": every platform of the row moves to `date` (the cloud publishes it then).
    func rescheduleCloud(_ row: CloudScheduleRow, to date: Date) async throws {
        guard surface.canReschedule else { throw StudioAPIError.invalidConfiguration("Bu hesap yayın tarihini değiştiremez.") }
        guard CloudScheduleList.isValidNewDate(date) else {
            throw StudioAPIError.invalidConfiguration("Yeni tarih ileride olmalı.")
        }
        for id in row.scheduleIds { _ = try await dataService.reschedule(id, to: date) }
    }

    /// "Yayını iptal et": every platform of the row.
    func cancelCloud(_ row: CloudScheduleRow) async throws {
        guard surface.canCancelPublish else { throw StudioAPIError.invalidConfiguration("Bu hesap yayını iptal edemez.") }
        for id in row.scheduleIds { _ = try await dataService.cancelSchedule(id) }
    }
}
