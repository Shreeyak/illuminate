import SwiftUI
import BakeryCore

@main
struct BakeryApp: App {
    @State private var model = CounterModel()

    var body: some Scene {
        WindowGroup {
            CounterView(model: model)
                .onAppear { model.open() }
        }
    }
}

extension Color {
    init(crust: Double) { self.init(white: crust) }
    static func toasted() -> Color { Color(crust: 0.4) }
}
