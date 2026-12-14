// studio-pasteboard: "WhatsApp'a gönder" in two pastes. WhatsApp for Mac has no share extension
// and keeps only the picture when the clipboard holds a picture and text, so this helper:
//   1. puts the picture on the clipboard *lazily* (the data is handed over only when an app
//      actually pastes it);
//   2. the moment an app takes the picture (⌘V in a WhatsApp chat: the photo preview opens
//      with its caption field), waits a moment and replaces the clipboard with the caption;
//   3. so the second ⌘V, in the caption field, pastes the text. Then it exits.
// If nothing pastes within the time limit, the picture is left on the clipboard for good.
//
//   studio-pasteboard <image file> <caption file> [timeout seconds]
// Prints "pasted" when the picture was taken and the caption put in its place, "timeout"
// otherwise. Exit 0 either way; 2 for bad arguments or an unreadable picture.
import AppKit

let args = CommandLine.arguments
guard args.count >= 3,
      let image = NSImage(contentsOfFile: args[1]),
      let tiff = image.tiffRepresentation,
      let rep = NSBitmapImageRep(data: tiff),
      let png = rep.representation(using: .png, properties: [:])
else {
    FileHandle.standardError.write(Data("usage: studio-pasteboard <image> <caption-file> [timeout]\n".utf8))
    exit(2)
}
let caption = (try? String(contentsOfFile: args[2], encoding: .utf8)) ?? ""
let timeout = args.count >= 4 ? (Double(args[3]) ?? 180) : 180

final class Provider: NSObject, NSPasteboardItemDataProvider, @unchecked Sendable {
    let png: Data
    let tiff: Data
    let caption: String
    var swapScheduled = false
    var done = false

    init(png: Data, tiff: Data, caption: String) {
        self.png = png
        self.tiff = tiff
        self.caption = caption
    }

    func pasteboard(_ pasteboard: NSPasteboard?, item: NSPasteboardItem, provideDataForType type: NSPasteboard.PasteboardType) {
        item.setData(type == .tiff ? tiff : png, forType: type)
        guard !swapScheduled else { return }
        swapScheduled = true
        // Let the pasting app finish reading every type it wants, then put the caption in.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { self.swap() }
    }

    func swap() {
        guard !done else { return }
        done = true
        let board = NSPasteboard.general
        board.clearContents()
        if !caption.isEmpty { board.setString(caption, forType: .string) }
        print("pasted")
        exit(0)
    }

    func pasteboardFinishedWithDataProvider(_ pasteboard: NSPasteboard) {}

    func giveUp() {
        guard !done, !swapScheduled else { return }
        done = true
        // Still ours: leave the picture itself (not a promise) on the clipboard.
        let board = NSPasteboard.general
        board.clearContents()
        board.setData(png, forType: .png)
        board.setData(tiff, forType: .tiff)
        print("timeout")
        exit(0)
    }
}

let provider = Provider(png: png, tiff: tiff, caption: caption)
let board = NSPasteboard.general
board.clearContents()
let item = NSPasteboardItem()
item.setDataProvider(provider, forTypes: [.png, .tiff])
board.writeObjects([item])
let ownCount = board.changeCount

// Someone else wrote to the clipboard (the owner copied something): nothing more to do.
Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
    if NSPasteboard.general.changeCount != ownCount, !provider.done {
        print("replaced")
        exit(0)
    }
}
DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { provider.giveUp() }
RunLoop.main.run()
