import AppKit

/// Генерация иконки приложения TorrServer: набор PNG для iconutil.
/// Использование: swift make_icon.swift <папка iconset>

guard CommandLine.arguments.count >= 2 else {
    fputs("usage: make_icon.swift <out.iconset>\n", stderr)
    exit(2)
}

let outDir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

let specs: [(Int, String)] = [
    (16, "icon_16x16.png"),
    (32, "icon_16x16@2x.png"),
    (32, "icon_32x32.png"),
    (64, "icon_32x32@2x.png"),
    (128, "icon_128x128.png"),
    (256, "icon_128x128@2x.png"),
    (256, "icon_256x256.png"),
    (512, "icon_256x256@2x.png"),
    (512, "icon_512x512.png"),
    (1024, "icon_512x512@2x.png"),
]

func drawIcon(size s: CGFloat) {
    let inset = s * 0.055
    let rect = NSRect(x: inset, y: inset, width: s - 2 * inset, height: s - 2 * inset)
    let rounded = NSBezierPath(roundedRect: rect, xRadius: s * 0.225, yRadius: s * 0.225)
    let gradient = NSGradient(colors: [
        NSColor(calibratedRed: 0.05, green: 0.40, blue: 0.96, alpha: 1.0),
        NSColor(calibratedRed: 0.05, green: 0.78, blue: 0.70, alpha: 1.0),
    ])!
    gradient.draw(in: rounded, angle: -55)

    // Белый треугольник "play"
    let cx = s * 0.535
    let cy = s * 0.5
    let r = s * 0.215
    let tri = NSBezierPath()
    tri.move(to: NSPoint(x: cx - r * 0.72, y: cy + r))
    tri.line(to: NSPoint(x: cx - r * 0.72, y: cy - r))
    tri.line(to: NSPoint(x: cx + r * 0.95, y: cy))
    tri.close()
    NSColor.white.setFill()
    tri.fill()

    // Небольшая дуга сверху как знак потока
    if s >= 64 {
        let arc = NSBezierPath()
        arc.appendArc(withCenter: NSPoint(x: s * 0.5, y: s * 0.5), radius: s * 0.33,
                      startAngle: 35, endAngle: 145, clockwise: false)
        arc.lineWidth = max(1.0, s * 0.035)
        arc.lineCapStyle = .round
        NSColor(calibratedWhite: 1.0, alpha: 0.55).setStroke()
        arc.stroke()
    }
}

for (px, name) in specs {
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: px,
        pixelsHigh: px,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    NSGraphicsContext.current?.imageInterpolation = .high
    drawIcon(size: CGFloat(px))
    NSGraphicsContext.restoreGraphicsState()
    guard let data = rep.representation(using: .png, properties: [:]) else {
        fputs("failed to encode \(name)\n", stderr)
        exit(1)
    }
    try data.write(to: outDir.appendingPathComponent(name))
}
