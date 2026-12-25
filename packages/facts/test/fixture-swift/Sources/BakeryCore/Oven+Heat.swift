import BakeryTypes

extension Oven {
    func preheat(to degrees: Int) async throws {
        fill(1)
    }

    func fill(_ count: Int) {
        for n in 0..<count { add(Rack(number: n)) }
    }

    func reset() {
        fill(0)
        rest()
    }
}

extension Oven.Sensor {
    func calibrate() { _ = read() }
}

struct Rack {
    let number: Int
    func turn() {}
    func wipe() {}
}

final class OvenTimer {
    struct Tick { func log() {} }

    func start(minutes: Int, done: @escaping () -> Void) {}
    func next() async throws -> Tick? { nil }
    func beep() {}
    func stop() {}
}
