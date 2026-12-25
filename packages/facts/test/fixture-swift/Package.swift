// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "Bakery",
    products: [.library(name: "BakeryCore", targets: ["BakeryCore"])],
    targets: [
        .target(name: "BakeryTypes"),
        .target(name: "BakeryCore", dependencies: [.target(name: "BakeryTypes")], exclude: ["Old"]),
        .testTarget(name: "BakeryCoreTests", dependencies: ["BakeryCore"]),
    ]
)
