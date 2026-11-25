import StudioKit
import UIKit

// Marka → Seri on the iPhone (Faz S6): read-only. The next post's place (ground, family, phone
// frame), the rhythm Studio found and the style families with their rules. Families switched off
// and the rhythm are edited on the Mac (Marka → Seri).

final class BrandSeriesViewController: BrandListPage {
    init(model: BrandPageModel) {
        super.init(model: model, title: "Seri")
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func contentSignature() -> Int {
        var hasher = Hasher()
        hasher.combine(model.series)
        hasher.combine(model.hasLoaded)
        return hasher.finalize()
    }

    override func build() {
        guard let series = model.series, let profile = series.profile else {
            if !model.hasLoaded {
                let spinner = UIActivityIndicatorView(style: .medium)
                spinner.startAnimating()
                addBlock([spinner])
            } else {
                addBlock([
                    BrandUI.header("Seri profili henüz hesaplanmadı"),
                    BrandUI.footnote("Bir post onaylanınca ya da zamanlanınca Mac'te kendiliğinden hesaplanır."),
                ])
            }
            return
        }
        var next: [UIView] = [
            BrandUI.header("Sıradaki post"),
            UILabel.studio(SeriesText.nextSentence(series.next), size: 17, lines: 0, style: .body),
        ]
        if let previous = series.next?.previous {
            next.append(BrandUI.footnote("Önceki: “\(previous.title ?? "")” (\(SeriesText.ground(previous.ground)) zemin)"))
        }
        if let reason = series.next?.ground?.reason { next.append(BrandUI.footnote(reason)) }
        if let reason = series.next?.family?.reason { next.append(BrandUI.footnote(reason)) }
        addBlock(next, top: 6)
        addHairline()

        let rhythm = profile.rhythm ?? []
        var rhythmViews: [UIView] = [BrandUI.header("Ritim", detail: series.settings?.rhythm == "off" ? "Mac'te kapatıldı." : nil)]
        if rhythm.isEmpty {
            rhythmViews.append(BrandUI.footnote("Güvenilir bir desen bulunamadı."))
        } else {
            for rule in rhythm {
                let confidence = rule.confidence.map { " · %\(Int(($0 * 100).rounded()))" } ?? ""
                rhythmViews.append(UILabel.studio((rule.text ?? rule.id) + confidence, size: 15, lines: 0, style: .subheadline))
            }
        }
        addBlock(rhythmViews)
        addHairline()

        // Faz I3: how the brand writes its captions; new captions follow the post's family.
        let off = series.disabledFamilies
        let voice = profile.voice
        var voiceViews: [UIView] = [BrandUI.header("Açıklama tonu", detail: voice?.overall?.captioned.map { "\($0) açıklamadan öğrenildi." })]
        if let overall = voice?.overall {
            if let guidance = voice?.freshSummary?.overall, !guidance.isEmpty {
                voiceViews.append(UILabel.studio(guidance, size: 15, lines: 0, style: .body))
            }
            for line in overall.text ?? [] {
                voiceViews.append(UILabel.studio(line, size: 15, lines: 0, style: .subheadline))
            }
            for caption in SeriesText.exemplars(overall, disabled: off, limit: 2) {
                voiceViews.append(BrandUI.footnote("“\(caption)”"))
            }
        } else {
            voiceViews.append(BrandUI.footnote("Henüz öğrenilmedi."))
        }
        addBlock(voiceViews)
        addHairline()

        addBlock([BrandUI.header("Aileler", detail: "Kapatmak ve ritmi düzeltmek Mac'te: Marka → Seri.")])
        for family in profile.families ?? [] {
            var lines = family.rules ?? []
            if let guidance = SeriesText.familyGuidance(voice, family: family.id) {
                lines.append("Açıklama: \(guidance)")
            } else if let first = voice?.family(family.id)?.text?.prefix(3), !first.isEmpty {
                lines.append("Açıklama: " + first.joined(separator: "; "))
            }
            let rules = lines.joined(separator: "\n")
            let title = family.name + (off.contains(family.id) ? " (kapalı)" : "")
            let row = BrandRowView(title: title, detail: rules.isEmpty ? nil : rules, value: SeriesText.familyLine(family), chevron: false)
            row.titleLabel.textColor = off.contains(family.id) ? IOSTheme.textSecondary : IOSTheme.textPrimary
            column.addArrangedSubview(row)
            addHairline(inset: IOSTheme.gutter)
        }
    }
}
