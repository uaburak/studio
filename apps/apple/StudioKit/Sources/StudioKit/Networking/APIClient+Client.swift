import Foundation

/// The customer surface (`/api/client/*`, client-portal.ts), invites and account deletion. A
/// `client` session reaches only these and `/api/auth/*`; every query is limited to the account's
/// brands on the server.
extension APIClient {
    // MARK: Invites (public)

    /// `POST /api/auth/invites/inspect`: who the invite is for (masked e-mail). An unknown, used
    /// or expired token answers `valid: false`.
    public func inspectInvite(token: String) async throws(StudioAPIError) -> InviteInspection {
        struct Body: Encodable { var token: String }
        return try await send(InviteInspection.self, .post, "/api/auth/invites/inspect", body: Body(token: token))
    }

    /// `POST /api/auth/invites/accept`: sets the password and signs in (the invite is used up).
    public func acceptInvite(_ input: InviteAcceptRequest) async throws(StudioAPIError) -> SessionIssued {
        try await send(SessionIssued.self, .post, "/api/auth/invites/accept", body: input)
    }

    // MARK: Account

    /// `POST /api/auth/account/delete` (204): the signed-in account is deleted for good.
    /// 401: wrong password; 409: the last owner cannot.
    public func deleteAccount(password: String) async throws(StudioAPIError) {
        _ = try await data(for: try await makeRequest(.post, "/api/auth/account/delete", body: try encode(AccountDeleteRequest(password: password))))
    }

    // MARK: Brands and posts

    public func clientBrands() async throws(StudioAPIError) -> [ClientBrand] {
        try await get(ClientBrandList.self, "/api/client/brands").items
    }

    /// One page of the posts sent to the customer (newest first).
    public func clientContents(brandId: EntityID? = nil, state: ClientContentState? = nil, limit: Int = 100, cursor: String? = nil) async throws(StudioAPIError) -> Page<ClientContentSummary> {
        try await get(Page<ClientContentSummary>.self, "/api/client/contents", query: [
            "brandId": brandId, "state": state?.rawValue, "limit": String(limit), "cursor": cursor,
        ])
    }

    /// Every page (at most `maxPages` of 100).
    public func allClientContents(brandId: EntityID? = nil, state: ClientContentState? = nil, maxPages: Int = 10) async throws(StudioAPIError) -> [ClientContentSummary] {
        try await all(ClientContentSummary.self, "/api/client/contents", query: ["brandId": brandId, "state": state?.rawValue], maxPages: maxPages)
    }

    public func clientContent(_ id: EntityID) async throws(StudioAPIError) -> ClientContent {
        try await get(ClientContent.self, "/api/client/contents/\(Self.enc(id))")
    }

    public func clientFeedback(contentId: EntityID) async throws(StudioAPIError) -> [ClientFeedback] {
        try await get(ClientFeedbackList.self, "/api/client/contents/\(Self.enc(contentId))/feedback").items
    }

    /// Approve the version that was sent. 409 `hash_mismatch`: the owner sent a newer one (reload).
    public func clientApprove(contentId: EntityID, _ input: ClientApprove) async throws(StudioAPIError) -> ClientContent {
        try await send(ClientContent.self, .post, "/api/client/contents/\(Self.enc(contentId))/approve", body: input)
    }

    /// Ask for changes (a note to the agency, optionally pinned on a slide).
    public func clientRequestChanges(contentId: EntityID, _ input: ClientFeedbackCreate) async throws(StudioAPIError) -> ClientContent {
        try await send(ClientContent.self, .post, "/api/client/contents/\(Self.enc(contentId))/request-changes", body: input)
    }

    /// A note without a decision.
    public func clientComment(contentId: EntityID, _ input: ClientFeedbackCreate) async throws(StudioAPIError) -> ClientFeedback {
        try await send(ClientFeedback.self, .post, "/api/client/contents/\(Self.enc(contentId))/comments", body: input)
    }

    // MARK: Calendar and results

    public func clientCalendar(brandId: EntityID? = nil, from: Date? = nil, to: Date? = nil) async throws(StudioAPIError) -> ClientCalendar {
        try await get(ClientCalendar.self, "/api/client/calendar", query: [
            "brandId": brandId, "from": from.map(Timestamp.format), "to": to.map(Timestamp.format),
        ])
    }

    public func clientPerformance(brandId: EntityID? = nil, days: Int = 30) async throws(StudioAPIError) -> ClientPerformance {
        let clamped = min(max(days, ClientPerformance.dayRange.lowerBound), ClientPerformance.dayRange.upperBound)
        return try await get(ClientPerformance.self, "/api/client/performance", query: ["brandId": brandId, "days": String(clamped)])
    }

    // MARK: Uploads

    public func clientUploads(brandId: EntityID? = nil, limit: Int = 100, cursor: String? = nil) async throws(StudioAPIError) -> Page<ClientUpload> {
        try await get(Page<ClientUpload>.self, "/api/client/uploads", query: ["brandId": brandId, "limit": String(limit), "cursor": cursor])
    }

    /// `POST /api/client/uploads` (multipart `file`, `brandId`, `note`). 413: too large; 415: type
    /// not allowed; 429: 60 files an hour.
    public func clientUpload(_ file: UploadFile, brandId: EntityID, note: String, progress: (@Sendable (Double) -> Void)? = nil) async throws(StudioAPIError) -> ClientUpload {
        var form = MultipartForm()
        form.addField("brandId", brandId)
        let trimmed = String(note.trimmingCharacters(in: .whitespacesAndNewlines).prefix(ClientUpload.noteMax))
        if !trimmed.isEmpty { form.addField("note", trimmed) }
        var bodyFile: URL?
        var body = Data()
        if let source = file.fileURL {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("studio-client-upload-\(UUID().uuidString).multipart")
            do {
                try form.writeBody(to: url, fileField: "file", filename: file.filename, mimeType: file.mimeType, source: source)
            } catch {
                throw .invalidConfiguration("Dosya hazırlanamadı: \(error.localizedDescription)")
            }
            bodyFile = url
        } else {
            form.addFile("file", filename: file.filename, mimeType: file.mimeType, data: file.data)
            body = form.finalize()
        }
        defer { if let bodyFile { try? FileManager.default.removeItem(at: bodyFile) } }
        var request = try await makeRequest(.post, "/api/client/uploads")
        request.setValue(form.contentType, forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = file.fileURL == nil ? 120 : 600
        let transport = ForegroundUploadTransport(session: session)
        let data: Data
        let response: URLResponse
        do {
            if let bodyFile {
                (data, response) = try await transport.upload(request, bodyFile: bodyFile, tag: nil, progress: progress)
            } else {
                (data, response) = try await transport.upload(request, body: body, progress: progress)
            }
        } catch {
            throw StudioAPIError.from(error)
        }
        try Self.check(response, data)
        progress?(1)
        return try decode(ClientUpload.self, from: data)
    }

    // MARK: Media

    /// `GET /api/client/media/{id}`: the whole file (Range and If-None-Match are honoured).
    public func clientMediaURL(_ id: EntityID) throws(StudioAPIError) -> URL {
        try url("/api/client/media/\(Self.enc(id))")
    }

    /// `GET /api/client/media/{id}/thumbnail?w=` (WebP; only pictures).
    public func clientThumbnailURL(_ id: EntityID, width: Int) throws(StudioAPIError) -> URL {
        try url("/api/client/media/\(Self.enc(id))/thumbnail", query: ["w": String(AssetThumbnail.width(for: Double(width)))])
    }

    /// An authorised request for a media URL (a video downloaded once into the disk cache).
    public func authorizedRequest(_ url: URL) async throws(StudioAPIError) -> URLRequest {
        var request = URLRequest(url: url)
        request.timeoutInterval = 300
        for (name, value) in try await authHeaders() { request.setValue(value, forHTTPHeaderField: name) }
        return request
    }

    public func clientMediaData(_ id: EntityID) async throws(StudioAPIError) -> Data {
        try await data(for: try await authorizedRequest(try clientMediaURL(id)))
    }

    /// The thumbnail and whether the server sent the original instead (`x-studio-thumbnail:
    /// original`, when resizing failed). A file that has no thumbnail (415) comes whole.
    public func clientThumbnail(_ id: EntityID, width: Int) async throws(StudioAPIError) -> ThumbnailAnswer {
        let request = try await authorizedRequest(try clientThumbnailURL(id, width: width))
        let response: (Data, URLResponse)
        do {
            response = try await dataAndResponse(for: request)
        } catch {
            if Self.shouldFallBackToOriginal(error), error.code != .notFound {
                return ThumbnailAnswer(data: try await clientMediaData(id), isOriginal: true)
            }
            throw error
        }
        let marker = (response.1 as? HTTPURLResponse)?.value(forHTTPHeaderField: "x-studio-thumbnail")
        return ThumbnailAnswer(data: response.0, isOriginal: marker?.lowercased() == "original")
    }
}
