import Foundation
import WebKit
import XCTest

/// Uses the renderer's actual faces and font files in iOS WebKit.
@MainActor
final class TerminalFontTests: XCTestCase {
    private final class Navigation: NSObject, WKNavigationDelegate {
        let loaded: XCTestExpectation

        init(loaded: XCTestExpectation) {
            self.loaded = loaded
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            loaded.fulfill()
        }
    }

    func testTextAndIconsSelectSeparateFacesAtBothWeights() async throws {
        let bundle = Bundle(for: TerminalFontTests.self)
        let stylesheet = try XCTUnwrap(bundle.url(forResource: "index", withExtension: "css"))
        let css = try String(contentsOf: stylesheet, encoding: .utf8)
        let facePattern = #"@font-face\s*\{[^}]*font-family:\s*"FiraCode Nerd Font";[^}]*\}"#
        let matches = try NSRegularExpression(pattern: facePattern)
            .matches(in: css, range: NSRange(css.startIndex..., in: css))
        var faces = matches.compactMap { Range($0.range, in: css).map { String(css[$0]) } }
            .joined(separator: "\n")
        XCTAssertEqual(matches.count, 4)

        // Inline the test bundle files so the blank document needs no server or
        // resource-loading permissions. Keep the renderer's local() sources.
        for face in ["Regular", "Bold", "Icons"] {
            let name = "FiraCodeNerdFont-\(face)"
            let url = try XCTUnwrap(bundle.url(forResource: name, withExtension: "woff2"))
            let encoded = try Data(contentsOf: url).base64EncodedString()
            faces = faces.replacingOccurrences(
                of: "./assets/fonts/\(name).woff2",
                with: "data:font/woff2;base64,\(encoded)"
            )
        }

        let webView = WKWebView(frame: .zero)
        let loaded = expectation(description: "Font test document loaded")
        let navigation = Navigation(loaded: loaded)
        webView.navigationDelegate = navigation
        webView.loadHTMLString("<!doctype html><title>Terminal fonts</title>", baseURL: nil)
        await fulfillment(of: [loaded], timeout: 10)
        withExtendedLifetime(navigation) {}

        let result = try await webView.callAsyncJavaScript(
            """
            const stylesheet = document.createElement("style");
            stylesheet.textContent = faces;
            document.head.append(stylesheet);
            const selectedWeights = [];
            for (const weight of [400, 700]) {
                const font = weight + ' 16px "FiraCode Nerd Font"';
                const [text] = await document.fonts.load(font, "A");
                const icons = await document.fonts.load(font, "");
                if (!text || icons.length !== 1 || icons[0] === text ||
                    text.status !== "loaded" || icons[0].status !== "loaded" ||
                    text.weight !== String(weight) || icons[0].weight !== String(weight)) {
                    throw new Error("Wrong text or icon face at weight " + weight);
                }
                selectedWeights.push(icons[0].weight);
            }
            return selectedWeights;
            """,
            arguments: ["faces": faces],
            contentWorld: .page
        )
        XCTAssertEqual(result as? [String], ["400", "700"])
    }
}
