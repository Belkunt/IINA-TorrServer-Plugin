import AppKit
import UniformTypeIdentifiers

/// Назначает приложение обработчиком по умолчанию для типа файлов.
/// Использование: set_default_handler <путь к .app> <UTI | расширение, например torrent>
///
/// macOS при смене обработчика показывает системный запрос на подтверждение.
/// Скрипт ждёт нажатия кнопки «Использовать <Приложение>» и затем проверяет результат.

guard CommandLine.arguments.count >= 3 else {
    fputs("usage: set_default_handler <app> <uti-or-extension>\n", stderr)
    exit(2)
}

let appURL = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
let typeArg = CommandLine.arguments[2]
let uti: UTType
if typeArg.contains(".") {
    uti = UTType(typeArg) ?? UTType(exportedAs: typeArg)
} else {
    guard let t = UTType(filenameExtension: typeArg) else {
        fputs("error: неизвестный тип \(typeArg)\n", stderr)
        exit(1)
    }
    uti = t
}

func currentHandler() -> URL? {
    NSWorkspace.shared.urlForApplication(toOpen: uti)?.standardizedFileURL
}

if let current = currentHandler(), current.path == appURL.path {
    print("Уже обработчик по умолчанию: \(appURL.path)")
    exit(0)
}

print("Назначение обработчика по умолчанию: \(appURL.path) для \(uti.identifier)")
print("Если macOS покажет запрос на подтверждение — нажмите «Использовать \(appURL.deletingPathExtension().lastPathComponent)».")

var done = false
var resultError: Error?
NSWorkspace.shared.setDefaultApplication(at: appURL, toOpen: uti) { error in
    resultError = error
    done = true
}

let deadline = Date().addingTimeInterval(180)
while !done && Date() < deadline {
    // Пользователь мог подтвердить запрос — проверяем фактический обработчик.
    if let current = currentHandler(), current.path == appURL.path {
        print("Обработчик по умолчанию: \(current.path)")
        exit(0)
    }
    RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.1))
}

if let error = resultError {
    fputs("error: \(error.localizedDescription)\n", stderr)
    exit(1)
}
if !done {
    fputs("error: подтверждение смены обработчика не получено (таймаут 180 с)\n", stderr)
    exit(1)
}
if let current = currentHandler(), current.path == appURL.path {
    print("Обработчик по умолчанию: \(current.path)")
    exit(0)
}
fputs("warning: обработчик по умолчанию не изменился: \(currentHandler()?.path ?? "не определён")\n", stderr)
exit(3)
