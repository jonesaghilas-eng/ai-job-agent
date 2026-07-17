import SwiftUI

struct RuntimePlaceholderView: View {
  let title: String
  let detail: String
  let isLoading: Bool
  let retry: (() -> Void)?
  var retryTitle = "Försök igen"
  let resume: (() -> Void)?
  var resumeTitle = "Återuppta"
  let diagnostics: () -> Void

  init(
    title: String,
    detail: String,
    isLoading: Bool,
    retry: (() -> Void)? = nil,
    retryTitle: String = "Försök igen",
    resume: (() -> Void)? = nil,
    resumeTitle: String = "Återuppta",
    diagnostics: @escaping () -> Void
  ) {
    self.title = title
    self.detail = detail
    self.isLoading = isLoading
    self.retry = retry
    self.retryTitle = retryTitle
    self.resume = resume
    self.resumeTitle = resumeTitle
    self.diagnostics = diagnostics
  }

  var body: some View {
    ZStack {
      LinearGradient(
        colors: [
          Color(nsColor: .windowBackgroundColor),
          Color(red: 0.12, green: 0.55, blue: 0.48).opacity(0.06),
        ],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
      )
      .ignoresSafeArea()

      Circle()
        .fill(Color(red: 0.12, green: 0.55, blue: 0.48).opacity(0.08))
        .frame(width: 360, height: 360)
        .blur(radius: 80)
        .offset(x: -320, y: -220)

      VStack(spacing: 22) {
        VStack(spacing: 24) {
          iconView

          VStack(spacing: 10) {
            Text("LOKAL ARBETSYTA")
              .font(.caption2.weight(.semibold))
              .tracking(1.5)
              .foregroundStyle(Color(red: 0.12, green: 0.55, blue: 0.48))

            Text(title)
              .font(.system(size: 27, weight: .semibold, design: .rounded))
              .foregroundStyle(.primary)

            Text(detail)
              .font(.system(size: 15))
              .foregroundStyle(.secondary)
              .multilineTextAlignment(.center)
              .lineSpacing(3)
              .frame(maxWidth: 460)
          }

          if isLoading {
            VStack(spacing: 10) {
              ProgressView()
                .progressViewStyle(.linear)
                .tint(Color(red: 0.12, green: 0.55, blue: 0.48))
                .frame(width: 240)

              Text("Det här kan ta en liten stund vid första starten")
                .font(.caption)
                .foregroundStyle(.tertiary)
            }
          } else {
            HStack(spacing: 10) {
              if let resume {
                Button(resumeTitle, systemImage: "play.fill", action: resume)
                  .buttonStyle(.borderedProminent)
                  .tint(Color(red: 0.12, green: 0.55, blue: 0.48))
              } else if let retry {
                Button(retryTitle, systemImage: "arrow.clockwise", action: retry)
                  .buttonStyle(.borderedProminent)
                  .tint(Color(red: 0.11, green: 0.13, blue: 0.16))
              }
              if let retry, resume != nil {
                Button(retryTitle, systemImage: "arrow.clockwise", action: retry)
                  .buttonStyle(.bordered)
              }
              Button("Öppna diagnostik", systemImage: "stethoscope", action: diagnostics)
                .buttonStyle(.bordered)
            }
            .controlSize(.large)
          }

          Divider()
            .frame(maxWidth: 460)

          HStack(spacing: 8) {
            Image(systemName: "lock.shield")
              .foregroundStyle(Color(red: 0.12, green: 0.55, blue: 0.48))
            Text("Tjänsten, databasen och workern körs lokalt på din Mac")
              .foregroundStyle(.secondary)
          }
          .font(.caption)
        }
        .padding(.horizontal, 52)
        .padding(.vertical, 44)
        .frame(maxWidth: 620)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay {
          RoundedRectangle(cornerRadius: 24, style: .continuous)
            .strokeBorder(Color.primary.opacity(0.09))
        }
        .shadow(color: .black.opacity(0.08), radius: 30, y: 14)

        if isLoading {
          Button("Öppna diagnostik", systemImage: "stethoscope", action: diagnostics)
            .buttonStyle(.plain)
            .font(.caption.weight(.medium))
            .foregroundStyle(.secondary)
        }
      }
      .padding(40)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private var iconView: some View {
    ZStack {
      RoundedRectangle(cornerRadius: 17, style: .continuous)
        .fill(Color(red: 0.10, green: 0.12, blue: 0.15))
        .frame(width: 68, height: 68)
        .shadow(color: .black.opacity(0.16), radius: 12, y: 6)

      Image(systemName: isLoading ? "network" : "exclamationmark.triangle.fill")
        .font(.system(size: 27, weight: .medium))
        .foregroundStyle(isLoading ? Color(red: 0.48, green: 0.84, blue: 0.75) : .orange)

      if isLoading {
        ProgressView()
          .controlSize(.small)
          .tint(.white)
          .offset(x: 25, y: 25)
      }
    }
    .frame(width: 76, height: 76)
  }
}
