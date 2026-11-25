import Foundation

/// The series profile (Faz S): other conformers keep compiling and have none.
extension StudioDataService {
    public func seriesProfile(brandId: EntityID) async throws -> BrandSeriesProfile? { nil }
}

extension RemoteStudioDataService {
    public func seriesProfile(brandId: EntityID) async throws -> BrandSeriesProfile? {
        try await client.seriesProfile(brandId: brandId)
    }
}
