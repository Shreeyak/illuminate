import Testing
@testable import BakeryCore
import BakeryTypes

final class FakeOven: Baking {
    var temperature: Double { 0 }
    func bake(_ loaf: Loaf, for minutes: Int) async throws -> Loaf { loaf }
}

struct KitchenTests {
    @Test func serves() async throws {
        let kitchen = Kitchen(oven: FakeOven())
        kitchen.plan(for: .rye)
        #expect(try await kitchen.serve(Order(minutes: 3, kind: .rye)).count == 8)
    }
}
