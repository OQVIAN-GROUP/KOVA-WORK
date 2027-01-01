class Kova < Formula
  desc "Autonomous multi-model coding agent CLI by OQVIAN"
  homepage "https://github.com/OQVIAN-GROUP/KOVA-WORK"
  version "0.10.4"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/download/v#{version}/kova-macos-aarch64.tar.gz"
      sha256 "REPLACE_WITH_MACOS_AARCH64_SHA256"
    end
  end

  on_linux do
    on_intel do
      url "https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/download/v#{version}/kova-linux-x86_64.tar.gz"
      sha256 "REPLACE_WITH_LINUX_X86_64_SHA256"
    end
  end

  def install
    bin.install "kova"
  end

  test do
    assert_match "KOVA headless CLI", shell_output("#{bin}/kova --help")
  end
end
