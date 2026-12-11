// The Vision requests the helper runs. Each takes an upright CGImage and returns plain values.
import CoreGraphics
import CoreVideo
import Foundation
import Vision

// MARK: - OCR (VNRecognizeTextRequest)

/// The supported code for a requested language ("tr" → "tr-TR", "en" → "en-US").
func resolveLanguage(_ requested: String, supported: [String]) -> String? {
    if supported.contains(requested) { return requested }
    let lower = requested.lowercased()
    if let exact = supported.first(where: { $0.lowercased() == lower }) { return exact }
    let prefix = lower.split(separator: "-").first.map(String.init) ?? lower
    return supported.first(where: { $0.lowercased().hasPrefix("\(prefix)-") || $0.lowercased() == prefix })
}

public func recognizeText(
    _ image: CGImage,
    languages: [String] = ["tr-TR", "en-US"],
    accurate: Bool = true,
    languageCorrection: Bool = true
) throws -> OcrResult {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = accurate ? .accurate : .fast
    request.usesLanguageCorrection = languageCorrection
    let supported = (try? request.supportedRecognitionLanguages()) ?? []
    var used: [String] = []
    var unsupported: [String] = []
    for language in languages {
        if let code = resolveLanguage(language, supported: supported) {
            if !used.contains(code) { used.append(code) }
        } else {
            unsupported.append(language)
        }
    }
    if !used.isEmpty { request.recognitionLanguages = used }
    if #available(macOS 13.0, *) { request.automaticallyDetectsLanguage = used.isEmpty }

    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        throw HelperError.vision(error)
    }
    var lines: [OcrLine] = []
    for observation in request.results ?? [] {
        guard let candidate = observation.topCandidates(1).first else { continue }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        lines.append(
            OcrLine(
                text: text, confidence: Double(candidate.confidence),
                box: topLeftBox(observation.boundingBox)))
    }
    // Reading order: sort by vertical centre first, bucket into rows, then sort each row by x.
    let byY = lines.sorted { a, b in
        let ay = a.box.y + a.box.height / 2
        let by = b.box.y + b.box.height / 2
        if ay != by { return ay < by }
        return a.box.x < b.box.x
    }
    var rows: [(anchorY: Double, anchorHeight: Double, items: [OcrLine])] = []
    for line in byY {
        let lineY = line.box.y + line.box.height / 2
        if let lastIndex = rows.indices.last {
            let tolerance = min(rows[lastIndex].anchorHeight, line.box.height) / 2
            if abs(lineY - rows[lastIndex].anchorY) <= tolerance {
                rows[lastIndex].items.append(line)
                continue
            }
        }
        rows.append((anchorY: lineY, anchorHeight: line.box.height, items: [line]))
    }
    let orderedLines = rows.flatMap { row in
        row.items.sorted { a, b in
            if a.box.x != b.box.x { return a.box.x < b.box.x }
            return a.box.y < b.box.y
        }
    }
    return OcrResult(
        languages: used, unsupportedLanguages: unsupported, lines: orderedLines,
        text: orderedLines.map(\.text).joined(separator: "\n"))
}

// MARK: - Classification (VNClassifyImageRequest)

public func classify(_ image: CGImage, minConfidence: Double = 0.08, maxLabels: Int = 12) throws
    -> ClassifyResult
{
    let request = VNClassifyImageRequest()
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        throw HelperError.vision(error)
    }
    let labels = (request.results ?? [])
        .filter { Double($0.confidence) >= minConfidence }
        .sorted { $0.confidence > $1.confidence }
        .prefix(max(1, maxLabels))
        .map { ClassifyLabel(identifier: $0.identifier, confidence: Double($0.confidence)) }
    return ClassifyResult(labels: Array(labels))
}

// MARK: - Feature print (VNGenerateImageFeaturePrintRequest)

func featurePrintObservation(_ image: CGImage) throws -> VNFeaturePrintObservation {
    let request = VNGenerateImageFeaturePrintRequest()
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        throw HelperError.vision(error)
    }
    guard let observation = request.results?.first else {
        throw HelperError("vision_failed", "Benzerlik izi üretilemedi.")
    }
    return observation
}

/// The observation's elements as Float32 (Vision gives float or double).
func featureValues(_ observation: VNFeaturePrintObservation) -> [Float] {
    let count = observation.elementCount
    return observation.data.withUnsafeBytes { raw -> [Float] in
        switch observation.elementType {
        case .double:
            return (0..<count).map { Float(raw.load(fromByteOffset: $0 * 8, as: Double.self)) }
        default:
            return (0..<count).map { raw.load(fromByteOffset: $0 * 4, as: Float.self) }
        }
    }
}

public func featurePrint(_ image: CGImage) throws -> FeaturePrintResult {
    let observation = try featurePrintObservation(image)
    let values = featureValues(observation)
    var bytes = Data(capacity: values.count * 4)
    for value in values {
        var little = value.bitPattern.littleEndian
        withUnsafeBytes(of: &little) { bytes.append(contentsOf: $0) }
    }
    return FeaturePrintResult(
        revision: observation.requestRevision, count: values.count,
        data: bytes.base64EncodedString())
}

/// Vision's own distance between two pictures' feature prints.
public func featureDistance(_ a: CGImage, _ b: CGImage) throws -> Double {
    let first = try featurePrintObservation(a)
    let second = try featurePrintObservation(b)
    var distance: Float = 0
    do {
        try first.computeDistance(&distance, to: second)
    } catch {
        throw HelperError.vision(error)
    }
    return Double(distance)
}

/// Euclidean distance of two decoded feature prints (what the API computes in JS).
public func euclidean(_ a: [Float], _ b: [Float]) -> Double {
    guard a.count == b.count else { return .infinity }
    var sum: Double = 0
    for i in 0..<a.count {
        let d = Double(a[i]) - Double(b[i])
        sum += d * d
    }
    return sum.squareRoot()
}

/// Decode `FeaturePrintResult.data`.
public func decodeFeatureData(_ base64: String) -> [Float] {
    guard let data = Data(base64Encoded: base64) else { return [] }
    let count = data.count / 4
    return data.withUnsafeBytes { raw in
        (0..<count).map { Float(bitPattern: UInt32(littleEndian: raw.load(fromByteOffset: $0 * 4, as: UInt32.self))) }
    }
}

// MARK: - Foreground mask (VNGenerateForegroundInstanceMaskRequest, macOS 14+)

public var foregroundMaskAvailable: Bool {
    if #available(macOS 14.0, *) { return true }
    return false
}

private func withLockedBuffer<T>(
    _ buffer: CVPixelBuffer,
    expectedFormat: OSType = kCVPixelFormatType_OneComponent32Float,
    _ body: (UnsafeRawPointer, Int, Int, Int) throws -> T
) throws -> T {
    let format = CVPixelBufferGetPixelFormatType(buffer)
    guard format == expectedFormat else {
        throw HelperError("vision_failed", "Beklenmeyen piksel tamponu biçimi: \(format)")
    }
    let lockStatus = CVPixelBufferLockBaseAddress(buffer, .readOnly)
    guard lockStatus == kCVReturnSuccess else {
        throw HelperError("vision_failed", "Piksel tamponu kilitlenemedi.")
    }
    defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(buffer) else {
        throw HelperError("vision_failed", "Piksel tamponu okunamadı.")
    }
    return try body(
        UnsafeRawPointer(base), CVPixelBufferGetWidth(buffer), CVPixelBufferGetHeight(buffer),
        CVPixelBufferGetBytesPerRow(buffer))
}

public func foregroundMask(
    _ image: CGImage,
    instances mode: String = "all",
    crop: Bool = true,
    output: String? = nil
) throws -> MaskResult {
    guard #available(macOS 14.0, *) else {
        throw HelperError.unsupportedOS("Arka plan ayırma macOS 14 ya da üstünü ister.")
    }
    let request = VNGenerateForegroundInstanceMaskRequest()
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        throw HelperError.vision(error)
    }
    guard let observation = request.results?.first, !observation.allInstances.isEmpty else {
        throw HelperError.noForeground("Fotoğrafta arka plandan ayrılabilen bir nesne bulunamadı.")
    }

    // Instance areas from the low-resolution label map (each pixel holds its instance number).
    let labelMap = observation.instanceMask
    var counts: [Int: Int] = [:]
    let total = try withLockedBuffer(labelMap, expectedFormat: kCVPixelFormatType_OneComponent8) {
        base, width, height, rowBytes -> Int in
        for y in 0..<height {
            let row = base.advanced(by: y * rowBytes).assumingMemoryBound(to: UInt8.self)
            for x in 0..<width {
                let label = Int(row[x])
                if label != 0 { counts[label, default: 0] += 1 }
            }
        }
        return width * height
    }
    let areas = observation.allInstances.sorted().map {
        InstanceArea(instance: $0, area: total > 0 ? Double(counts[$0] ?? 0) / Double(total) : 0)
    }
    var chosen = observation.allInstances
    if mode == "largest", let largest = areas.max(by: { $0.area < $1.area }) {
        chosen = IndexSet(integer: largest.instance)
    }

    // Exact extent and coverage from the full-resolution soft mask.
    let scaled: CVPixelBuffer
    do {
        scaled = try observation.generateScaledMaskForImage(forInstances: chosen, from: handler)
    } catch {
        throw HelperError.vision(error)
    }
    let extent = try withLockedBuffer(scaled, expectedFormat: kCVPixelFormatType_OneComponent32Float) {
        base, width, height, rowBytes -> (minX: Int, minY: Int, maxX: Int, maxY: Int, covered: Double, width: Int, height: Int) in
        var minX = width
        var minY = height
        var maxX = -1
        var maxY = -1
        var covered: Double = 0
        for y in 0..<height {
            let row = base.advanced(by: y * rowBytes).assumingMemoryBound(to: Float.self)
            for x in 0..<width {
                let value = row[x]
                covered += Double(value)
                if value >= 0.5 {
                    if x < minX { minX = x }
                    if x > maxX { maxX = x }
                    if y < minY { minY = y }
                    if y > maxY { maxY = y }
                }
            }
        }
        return (minX, minY, maxX, maxY, covered, width, height)
    }
    guard extent.maxX >= extent.minX, extent.maxY >= extent.minY else {
        throw HelperError.noForeground("Ayrılan nesne çok küçük ya da belirsiz.")
    }
    let maskW = Double(extent.width)
    let maskH = Double(extent.height)
    let box = Box(
        x: Double(extent.minX) / maskW, y: Double(extent.minY) / maskH,
        width: Double(extent.maxX - extent.minX + 1) / maskW,
        height: Double(extent.maxY - extent.minY + 1) / maskH)
    let imageW = Double(image.width)
    let imageH = Double(image.height)
    let pixelBox = Box(
        x: (box.x * imageW).rounded(), y: (box.y * imageH).rounded(),
        width: (box.width * imageW).rounded(), height: (box.height * imageH).rounded())

    let cutout: CVPixelBuffer
    do {
        cutout = try observation.generateMaskedImage(
            ofInstances: chosen, from: handler, croppedToInstancesExtent: crop)
    } catch {
        throw HelperError.vision(error)
    }
    let png = try pngData(of: cutout)
    var written: String? = nil
    var inline: String? = nil
    if let output, !output.isEmpty {
        do {
            try png.write(to: URL(fileURLWithPath: output), options: .atomic)
        } catch {
            throw HelperError("write_failed", "Kesilmiş görsel yazılamadı: \(output)")
        }
        written = output
    } else {
        inline = png.base64EncodedString()
    }
    return MaskResult(
        instances: areas, used: chosen.sorted(), box: box, pixelBox: pixelBox,
        coverage: extent.covered / max(1, maskW * maskH),
        width: CVPixelBufferGetWidth(cutout), height: CVPixelBufferGetHeight(cutout),
        output: written, png: inline)
}

// MARK: - Instance masks (one mask per object; VNGenerateForegroundInstanceMaskRequest, macOS 14+)

/// `instance-masks`' default long side of the masks.
public let defaultInstanceMaskSide = 1024
/// The most objects one `instance-masks` returns (the largest first).
public let maxInstanceMasks = 16

/// The masks' size: the image's long side brought down to `maxSide` (never up), aspect kept.
public func instanceMaskSize(width: Int, height: Int, maxSide: Int) -> (width: Int, height: Int) {
    let w = max(1, width)
    let h = max(1, height)
    let side = max(1, maxSide)
    let long = max(w, h)
    guard long > side else { return (w, h) }
    let scale = Double(side) / Double(long)
    return (
        max(1, min(side, Int((Double(w) * scale).rounded()))),
        max(1, min(side, Int((Double(h) * scale).rounded())))
    )
}

/// PNG bytes of an opaque 8-bit grey picture (`pixels` row-major, top row first).
func greyPNG(_ pixels: [UInt8], width: Int, height: Int) throws -> Data {
    guard pixels.count == width * height,
        let provider = CGDataProvider(data: Data(pixels) as CFData),
        let image = CGImage(
            width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 8,
            bytesPerRow: width, space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    else {
        throw HelperError("encode_failed", "Maske PNG'si yazılamadı.")
    }
    return try pngData(of: image)
}

/// Every object Vision separates from the background, each its own mask: the full-resolution soft
/// mask of that one instance (`generateScaledMaskForImage`), averaged down to the masks' size and
/// cut at 0.5 (255 the object, 0 the rest). Box and area come from the full-resolution mask (0.5
/// too). Largest first, at most `maxInstanceMasks`; no object is an empty list (not an error).
public func instanceMasks(_ image: CGImage, maxSide: Int = defaultInstanceMaskSide) throws
    -> InstanceMasksResult
{
    guard #available(macOS 14.0, *) else {
        throw HelperError.unsupportedOS("Nesne seçimi macOS 14 ya da üstünü ister.")
    }
    guard maxSide >= 1 else { throw HelperError.badRequest("maxSide en az 1 olmalı.") }
    let size = instanceMaskSize(width: image.width, height: image.height, maxSide: min(8192, maxSide))
    let request = VNGenerateForegroundInstanceMaskRequest()
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        throw HelperError.vision(error)
    }
    guard let observation = request.results?.first, !observation.allInstances.isEmpty else {
        return InstanceMasksResult(width: size.width, height: size.height, objects: [])
    }

    let outW = size.width
    let outH = size.height
    var objects: [InstanceMaskObject] = []
    for instance in observation.allInstances {
        let scaled: CVPixelBuffer
        do {
            scaled = try observation.generateScaledMaskForImage(
                forInstances: IndexSet(integer: instance), from: handler)
        } catch {
            throw HelperError.vision(error)
        }
        let found = try withLockedBuffer(
            scaled, expectedFormat: kCVPixelFormatType_OneComponent32Float
        ) {
            base, width, height, rowBytes
                -> (pixels: [UInt8], on: Int, minX: Int, minY: Int, maxX: Int, maxY: Int, width: Int, height: Int) in
            var sums = [Float](repeating: 0, count: outW * outH)
            var cells = [Int32](repeating: 0, count: outW * outH)
            let column = (0..<width).map { min(outW - 1, $0 * outW / max(1, width)) }
            var on = 0
            var minX = width
            var minY = height
            var maxX = -1
            var maxY = -1
            // The mask's first row is the top of the picture (as in `foregroundMask`).
            for y in 0..<height {
                let row = base.advanced(by: y * rowBytes).assumingMemoryBound(to: Float.self)
                let rowCell = min(outH - 1, y * outH / max(1, height)) * outW
                for x in 0..<width {
                    let value = row[x]
                    let cell = rowCell + column[x]
                    sums[cell] += value
                    cells[cell] += 1
                    if value >= 0.5 {
                        on += 1
                        if x < minX { minX = x }
                        if x > maxX { maxX = x }
                        if y < minY { minY = y }
                        if y > maxY { maxY = y }
                    }
                }
            }
            var pixels = [UInt8](repeating: 0, count: outW * outH)
            for i in 0..<pixels.count where cells[i] > 0 && sums[i] / Float(cells[i]) >= 0.5 {
                pixels[i] = 255
            }
            return (pixels, on, minX, minY, maxX, maxY, width, height)
        }
        // Too small to show at the masks' size (or nothing at all): not a selectable object.
        guard found.on > 0, found.pixels.contains(255) else { continue }
        let maskW = Double(max(1, found.width))
        let maskH = Double(max(1, found.height))
        let box = Box(
            x: clamp01(Double(found.minX) / maskW), y: clamp01(Double(found.minY) / maskH),
            width: clamp01(Double(found.maxX - found.minX + 1) / maskW),
            height: clamp01(Double(found.maxY - found.minY + 1) / maskH))
        let png = try greyPNG(found.pixels, width: outW, height: outH)
        objects.append(
            InstanceMaskObject(
                instance: instance, area: clamp01(Double(found.on) / (maskW * maskH)), box: box,
                png: png.base64EncodedString()))
    }
    objects.sort { $0.area > $1.area }
    return InstanceMasksResult(
        width: outW, height: outH, objects: Array(objects.prefix(maxInstanceMasks)))
}

// MARK: - Saliency (VNGenerateAttentionBasedSaliencyImageRequest)

public func saliency(_ image: CGImage, columns: Int = 12, rows: Int = 12) throws -> SaliencyResult {
    let request = VNGenerateAttentionBasedSaliencyImageRequest()
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        throw HelperError.vision(error)
    }
    guard let observation = request.results?.first else {
        throw HelperError("vision_failed", "Dikkat haritası üretilemedi.")
    }
    let cols = min(64, max(1, columns))
    let rowsCount = min(64, max(1, rows))
    var sums = [Double](repeating: 0, count: cols * rowsCount)
    var counts = [Int](repeating: 0, count: cols * rowsCount)
    try withLockedBuffer(
        observation.pixelBuffer, expectedFormat: kCVPixelFormatType_OneComponent32Float
    ) { base, width, height, rowBytes in
        // The heat map's first row is the top of the picture.
        for y in 0..<height {
            let row = base.advanced(by: y * rowBytes).assumingMemoryBound(to: Float.self)
            let gy = min(rowsCount - 1, y * rowsCount / max(1, height))
            for x in 0..<width {
                let gx = min(cols - 1, x * cols / max(1, width))
                sums[gy * cols + gx] += Double(row[x])
                counts[gy * cols + gx] += 1
            }
        }
    }
    var grid = zip(sums, counts).map { $1 > 0 ? $0 / Double($1) : 0 }
    let peak = grid.max() ?? 0
    if peak > 0 { grid = grid.map { $0 / peak } }
    let objects = (observation.salientObjects ?? []).map {
        SalientObject(box: topLeftBox($0.boundingBox), confidence: Double($0.confidence))
    }
    return SaliencyResult(objects: objects, columns: cols, rows: rowsCount, grid: grid)
}
