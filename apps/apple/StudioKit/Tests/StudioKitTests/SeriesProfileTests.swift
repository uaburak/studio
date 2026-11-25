import Foundation
import Testing
@testable import StudioKit

/// Marka → Seri on the iPhone (Faz S6): the API's series profile decodes (unknown and missing
/// fields included) and reads in the same Turkish words as the Mac.
@Suite("Series profile")
struct SeriesProfileTests {
    private func client(_ handler: @escaping StubURLProtocol.Handler) -> APIClient {
        let host = uniqueHost()
        return APIClient(baseURL: URL(string: "http://\(host):8787/")!, session: StubURLProtocol.session(host: host, handler: handler))
    }

    static let json = #"""
    {"brandId":"b1","updatedAt":"2026-11-25T10:00:00.000Z",
     "settings":{"disabledFamilies":["graphic-stack-middle"],"rhythm":"auto","customGrounds":[]},
     "profile":{"v":1,"computedAt":"2026-11-25T10:00:00.000Z",
       "posts":[{"contentId":"c1","version":1,"title":"06 · Özellik · Akora dokun, duy","type":"post","status":"scheduled","at":"2026-11-30T17:00:00.000Z","dated":true,"source":"canvas","ground":"dark","groundColor":"#0A0A0A","colors":["#0A0A0A"],"device":{"present":true,"model":"iPhone"},"photo":false,"textDensity":"low","textChars":68,"headline":{"form":"stack","place":"top"},"category":"Özellik","categorySource":"title","archetype":null,"slides":1,"thumbnailAssetId":"a1","vision":false,"family":"device"},
                {"contentId":"c0","version":1,"title":"03 · Bu haftanın şarkısı · Olsun","type":"post","status":"published","at":"2026-11-20T22:33:58.000Z","dated":true,"source":"image","ground":"light","groundColor":"#F2F2F3","colors":[],"device":null,"photo":null,"textDensity":null,"textChars":null,"headline":null,"category":"Bu haftanın şarkısı","categorySource":"title","archetype":null,"slides":1,"thumbnailAssetId":null,"vision":false,"family":null}],
       "families":[{"id":"device","name":"Telefon çerçeveli · Özellik","kind":"device","headline":{"form":"stack","place":"top"},"count":8,"share":0.286,"examples":[{"contentId":"c1","title":"06 · Özellik","thumbnailAssetId":"a1"}],"topics":[{"category":"Özellik","count":6}],"grounds":[{"ground":"dark","count":4}],"device":{"count":8,"model":"iPhone"},"textDensity":"low","rules":["Zemin: koyu 4, açık 4","Uygulama ekranı telefon çerçevesinde (iPhone) (8/8)"]}],
       "rhythm":[{"id":"ground-alternate","kind":"alternate","attribute":"ground","sequence":["light","dark"],"category":null,"matches":26,"checked":26,"confidence":1,"text":"Zemin sırayla değişiyor: açık, koyu, açık, koyu… (uyum 26/26)"}],
       "categories":[{"key":"ozellik","label":"Özellik","count":7,"words":["akor"]}],
       "stats":{"posts":28,"measured":27,"vision":0,"unknown":0}},
     "next":{"position":29,"at":null,"category":null,"previous":{"contentId":"c30","title":"30 · Pro · Ayda ₺99,99","ground":"dark","family":"graphic-stack-top","at":"2027-01-02T17:00:00.000Z"},"next":null,
       "ground":{"value":"light","color":"#ECECEE","confidence":1,"reason":"Zemin sırayla değişiyor","rule":"ground-alternate"},
       "family":{"id":"device","name":"Telefon çerçeveli · Özellik","kind":"device","device":true,"deviceModel":"iPhone","confidence":0.857,"reason":"“Özellik” postları …","rule":"category-ozellik"}}}
    """#

    @Test func decodesTheProfileAndSaysTheNextPost() async throws {
        let api = client { request, _ in
            #expect(request.url?.path == "/api/brands/b1/series-profile")
            return .init(status: 200, body: Data(Self.json.utf8))
        }
        let series = try await api.seriesProfile(brandId: "b1")
        #expect(series.profile?.families?.first?.id == "device")
        #expect(series.profile?.posts?.first?.device?.present == true)
        #expect(series.profile?.posts?.last?.device == nil)
        #expect(series.disabledFamilies == ["graphic-stack-middle"])
        #expect(SeriesText.nextSentence(series.next) == "Sıradaki post #29: açık zemin, “Telefon çerçeveli · Özellik” ailesi, telefon çerçeveli.")
        #expect(series.profile?.families.map { $0.map(SeriesText.familyLine) } == ["8 post · %29"])
        #expect(series.profile?.rhythm?.first?.confidence == 1)
    }

    @Test func toleratesANeverComputedProfileAndOlderShapes() throws {
        let empty = try StudioJSON.decoder().decode(BrandSeriesProfile.self, from: Data(#"{"brandId":"b1","profile":null,"settings":{},"next":null,"updatedAt":null}"#.utf8))
        #expect(empty.profile == nil)
        #expect(SeriesText.nextSentence(empty.next) == "Sıradaki post için güvenilir bir kural yok; tasarım serbest.")
        let bare = try StudioJSON.decoder().decode(BrandSeriesProfile.self, from: Data(#"{"brandId":"b1"}"#.utf8))
        #expect(bare.disabledFamilies.isEmpty)
        #expect(SeriesText.ground("colour") == "renkli")
        #expect(JobType.brandSeriesProfile.label == "Seri profili")
    }

    /// Faz I3 / I6: the caption voice decodes, its summary is used only while it belongs to the
    /// voice, and a turned-off family's captions are never shown as examples.
    @Test func decodesTheCaptionVoice() throws {
        let json = #"""
        {"brandId":"b1","settings":{"disabledFamilies":["device"]},
         "profile":{"families":[],"voice":{"v":1,"hash":"h1",
           "overall":{"captioned":28,"text":["Uzunluk: genelde 163 karakter","Hitap: “sen” (17/17)"],
             "exemplars":[{"contentId":"c1","caption":"Akora dokun 🎸","familyId":"device","metric":null,"score":null},
                          {"contentId":"c2","caption":"Bu hafta ne çalıyorsun?","familyId":"graphic","metric":"rate","score":0.12}],
             "length":{"median":163,"q1":149,"q3":182},"newField":true},
           "families":[{"key":"graphic","label":"Grafik","voice":{"captioned":12,"text":["Açılış: çoğunlukla soruyla (%58)"],"exemplars":[]}}],
           "categories":[],
           "summary":{"hash":"h1","overall":"Samimi, kısa yaz.","families":[{"key":"graphic","text":"Soruyla aç."}],"categories":[],"model":"m","at":"2026-11-25T10:00:00.000Z"}}}}
        """#
        let series = try StudioJSON.decoder().decode(BrandSeriesProfile.self, from: Data(json.utf8))
        let voice = try #require(series.profile?.voice)
        #expect(voice.overall?.text?.last == "Hitap: “sen” (17/17)")
        #expect(voice.freshSummary?.overall == "Samimi, kısa yaz.")
        #expect(SeriesText.familyGuidance(voice, family: "graphic") == "Soruyla aç.")
        #expect(voice.family("graphic")?.captioned == 12)
        #expect(SeriesText.exemplars(voice.overall, disabled: series.disabledFamilies) == ["Bu hafta ne çalıyorsun?"])
        var stale = voice
        stale.hash = "h2"
        #expect(stale.freshSummary == nil)
    }
}
