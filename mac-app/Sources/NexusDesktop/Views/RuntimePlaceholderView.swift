import SwiftUI

struct RuntimePlaceholderView: View {
  let title: String
  let detail: String
  let isLoading: Bool
  let retry: (() -> Void)?
  let diagnostics: () -> Void

  var body: some View {
    VStack(spacing: 24) {
      HStack(spacing: 10) {
        Image(systemName: "sparkles")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(.white)
          .frame(width: 30, height: 30)
          .background(Color.accentColor, in: RoundedRectangle(cornerRadius: 8))
        Text("Nexus")
          .font(.system(size: 16, weight: .semibold, design: .rounded))
        Spacer()
        Label(isLoading ? "Startar" : "Kunde inte ansluta", systemImage: isLoading ? "circle.dotted" : "exclamationmark.circle")
          .font(.caption.weight(.medium))
          .foregroundStyle(isLoading ? Color.secondary : Color.orange)
      }
      .frame(maxWidth: 520)

      VStack(spacing: 16) {
        Group {
          if isLoading {
            ProgressView()
              .controlSize(.large)
          } else {
            Image(systemName: "bolt.horizontal.circle")
              .font(.system(size: 38, weight: .regular))
              .foregroundStyle(.orange)
          }
        }
        .frame(height: 42)

        VStack(spacing: 7) {
          Text(title)
            .font(.title2.weight(.semibold))
          Text(detail)
            .font(.body)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: 440)
        }

        if let retry {
          HStack(spacing: 10) {
            Button("Försök igen", systemImage: "arrow.clockwise", action: retry)
              .buttonStyle(.borderedProminent)
            Button("Öppna diagnostik", systemImage: "stethoscope", action: diagnostics)
          }
        }
      }
      .padding(.horizontal, 34)
      .padding(.vertical, 32)
      .frame(maxWidth: 560)
      .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
      .overlay {
        RoundedRectangle(cornerRadius: 16)
          .strokeBorder(Color.primary.opacity(0.08))
      }

      Text("Din lokala data och worker körs på den här datorn.")
        .font(.caption)
        .foregroundStyle(.tertiary)
    }
    .padding(32)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(nsColor: .windowBackgroundColor))
  }
}
