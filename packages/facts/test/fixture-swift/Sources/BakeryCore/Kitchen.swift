import BakeryTypes

/// Takes orders and hands them to whatever bakes.
public final class Kitchen {
    let oven: any Baking
    let pantry: Pantry
    private let store = OrderStore.make()

    public init(oven: any Baking = Oven.shared) {
        self.oven = oven
        self.pantry = Pantry()
    }

    public func serve(_ order: Order) async throws -> [Slice] {
        let dough = await pantry.take(500)
        let loaf = try await oven.bake(dough, for: order.minutes)
        let slices = loaf.sliced(into: 8)
        for slice in slices { slice.butter() }
        store.save(order)
        oven.rest()
        plan(for: order.kind)
        return slices
    }

    func plan(for kind: Loaf.Kind) {
        switch kind {
        case .rye: proofRye()
        case .wheat: proofWheat()
        case .spelt: proofSpelt()
        }
    }

    private func proofRye() {}
    private func proofWheat() {}
    private func proofSpelt() {}

    // What these are called on can't be told from the code, or fits more than one: no links.
    func unsure(_ things: [String: Any], maker: () -> Void) {
        things["oven"].map { $0 }
        lookup("timer").stop()
        maker()
        Ledger().close()
    }
}

public struct Order {
    public var minutes: Int
    public var kind: Loaf.Kind
}

final class OrderStore {
    static func make() -> OrderStore { OrderStore() }
    func save(_ order: Order) {
        run("INSERT INTO orders (minutes) VALUES (?)")
        _ = run("SELECT * FROM orders")
        print("UPDATE failed")
    }
    private func run(_ sql: String) {}
}
