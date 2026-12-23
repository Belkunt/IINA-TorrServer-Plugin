import AppKit

/// Обработчик документов .torrent для Finder.
/// Передаёт файлы в IINA; загрузку в TorrServer и подмену потока выполняет плагин IINA TorrServer.
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var receivedOpen = false

    func application(_ application: NSApplication, open urls: [URL]) {
        receivedOpen = true
        handle(urls)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Если приложение запустили напрямую (без файла), показать подсказку и выйти.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
            if !self.receivedOpen {
                self.showInfo(
                    "TorrServer",
                    "Открывайте файлы .torrent из Finder (двойной клик или «Открыть с помощью → TorrServer»).\n\n" +
                    "Плагин IINA TorrServer загрузит торрент в TorrServer и откроет онлайн-просмотр."
                )
                NSApp.terminate(nil)
            }
        }
    }

    private func handle(_ urls: [URL]) {
        let torrents = urls.filter {
            $0.isFileURL && $0.pathExtension.lowercased() == "torrent" &&
            FileManager.default.fileExists(atPath: $0.path)
        }
        guard !torrents.isEmpty else {
            finish()
            return
        }
        guard let iina = iinaURL() else {
            showInfo(
                "IINA не найдена",
                "Не удалось найти приложение IINA (/Applications/IINA.app). Установите IINA и повторите."
            )
            finish()
            return
        }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        NSWorkspace.shared.open(torrents, withApplicationAt: iina, configuration: config) { _, error in
            if let error = error {
                DispatchQueue.main.async {
                    self.showInfo("TorrServer", "Не удалось передать файл в IINA: \(error.localizedDescription)")
                    self.finish()
                }
            } else {
                self.finish()
            }
        }
    }

    private func iinaURL() -> URL? {
        let direct = URL(fileURLWithPath: "/Applications/IINA.app")
        if FileManager.default.fileExists(atPath: direct.path) {
            return direct
        }
        return NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.colliderli.iina")
    }

    private func showInfo(_ title: String, _ text: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.alertStyle = .informational
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    private func finish() {
        DispatchQueue.main.async {
            NSApp.terminate(nil)
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
