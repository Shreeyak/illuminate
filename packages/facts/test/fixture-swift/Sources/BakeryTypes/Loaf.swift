import Foundation

public struct Loaf: Sendable {
    public enum Kind: String { case rye, wheat, spelt }

    public let kind: Kind
    public var minutes: Int

    public init(kind: Kind, minutes: Int = 30) {
        self.kind = kind
        self.minutes = minutes
    }

    public var isDone: Bool { minutes <= 0 }

    public func sliced(into count: Int) -> [Slice] {
        (0..<count).map { _ in Slice() }
    }
}

public struct Slice {
    public init() {}
    public func butter() {}
}

/// Something that bakes. One type in the app does; the tests have another.
public protocol Baking: AnyObject {
    var temperature: Double { get }
    func bake(_ loaf: Loaf, for minutes: Int) async throws -> Loaf
    func rest()
}

public extension Baking {
    func rest() { coolDown() }
    func coolDown() {}
}

// Not public, so nothing outside this module can mean it.
struct Ledger {
    func close() {}
}
