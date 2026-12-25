import SwiftUI
import BakeryCore

@Observable final class CounterModel {
    private let kitchen = Kitchen()

    func open() {
        Task { try await kitchen.serve(next()) }
    }

    func next() -> Order { fatalError() }
    func close() {}
}

struct CounterView: View {
    let model: CounterModel

    var body: some View {
        VStack {
            header
            if let first = model.waiting { Text(first) }
            Button("Close") { model.close() }
        }
        .background(Color.toasted())
    }

    private var header: some View { Text("Bakery") }
}

extension CounterModel {
    var waiting: String? { nil }
}
