import BakeryTypes
import OSLog

public enum OvenError: Error { case cold, busy(Int) }

public final class Oven: Baking {
    public static let shared = Oven()

    private let timer = OvenTimer()
    private var racks: [Rack] = []
    var onDone: (() -> Void)?

    public init() {}

    convenience init(racks count: Int) {
        self.init()
        fill(count)
    }

    public var temperature: Double { sensor.read() }
    private var sensor: Sensor { Sensor(channel: 1) }

    public func bake(_ loaf: Loaf, for minutes: Int) async throws -> Loaf {
        guard temperature > 100 else { throw OvenError.cold }
        nonisolated(unsafe) let started = Date()
        try await preheat(to: 220)
        timer.start(minutes: minutes) { [weak self] in
            self?.finish(loaf)
        }
        while let tick = try await timer.next() {
            tick.log()
        }
        for rack in racks { rack.turn() }
        racks.first?.wipe()
        racks.forEach { $0.wipe() }
        log("baked", at: started)
        return loaf
    }

    private func finish(_ loaf: Loaf) {
        func ring(times: Int) { timer.beep() }
        ring(times: 3)
        onDone?()
        reset()
    }

    func add(_ rack: Rack) { racks.append(rack) }
    func add(count: Int) { fill(count) }

    deinit { timer.stop() }

    struct Sensor {
        let channel: Int
        func read() -> Double { Double(channel) }
    }
}

func log(_ message: String, at: Date) {}
func log(_ message: String, level: Int) {}

actor Pantry {
    var flour = 0 { didSet { note() } }
    func note() {}
    subscript(name: String) -> Int { flour }
    func take(_ grams: Int) -> Loaf {
        flour -= grams
        return Loaf(kind: .rye)
    }
}
