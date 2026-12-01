// Pinned source files and notices. Regenerate together after a reviewed crate or lock change.
export const mediaVersion: string = '0.1.0'
export const minimumRust: string = '1.88.0'
/** Fixed limits for the pinned media binary and each shipped source or notice file. */
export const maximumMediaBinaryBytes: number = 64 * 1024 * 1024
export const maximumMediaSourceBytes: number = 1024 * 1024
export const mediaSourceDigest: string = '791503305d058f2ffd63c2ea98c071be5c6ff2f9218f14a17dee3586b9a92a21'
export const mediaSourceFiles: readonly { readonly path: string; readonly sha256: string }[] = [
  { path: 'media/Cargo.toml', sha256: 'e15013aead19f3d2279e56b295a486b2da7967c26c4a5ca17399ded1c7573748' },
  { path: 'media/Cargo.lock', sha256: 'ded3cee3c32d990f089b0e4fba70222b200d386482869dff46d9987854451ed5' },
  { path: 'media/build.rs', sha256: 'fd8fac59c589459c46c32508f175ac47c60118612a7561c60e39ce2787d8bee2' },
  { path: 'media/src/allocations.rs', sha256: 'c752e4e7342e8886348da903854a624b2dbfcedfc0da087bc74ab80e4459434a' },
  { path: 'media/src/encoder.rs', sha256: '3cbf13ae83bed43f2a53968d3b20ba6390a4be524392d26e205e3aec6524093e' },
  { path: 'media/src/frame.rs', sha256: '72c300d8711076d8733eda6f6ec6d6e63c3db45970cfe83be75cdcf3d3b742f7' },
  { path: 'media/src/jobs.rs', sha256: '3e8cef01fbda58e4ae5f306dd9301c24ec230380014cd17491c5727fe5011f0d' },
  { path: 'media/src/ledger.rs', sha256: 'f0e72a8a178deff760cfe6c768f2660966de5c3c25fdff4eac732bea0f96c2c9' },
  { path: 'media/src/live.rs', sha256: 'a195cd510988345ce66e1e1f6931cf72877007cc12763c94547cf01efa36f4b6' },
  { path: 'media/src/main.rs', sha256: 'e1deb456a6b8c02c90b4e827110032ceb5bf42914d103cae1ea2f7a848af473f' },
  { path: 'media/src/place.rs', sha256: 'ceaa09508be7db15be751e9c4fe52ce93976a873ef06b4d0d1c771b1f102ca54' },
  { path: 'media/src/process_ownership.rs', sha256: '5f2913404de98e619166ed06b6c9830a2d07a3814fc263ee5b8ce20c21b55362' },
  { path: 'media/src/protocol.rs', sha256: '3060fe05ca5d63d291dec05449a3fa9f79bcd114e4fbd26e487619fe62ab68be' },
  { path: 'media/src/queue.rs', sha256: '8c5993bc5d2fdbdb4e5684cad9236af6c4a03e711e658256fb4ed27e413cc7fa' },
  { path: 'media/src/recording.rs', sha256: 'a2ffcc13f1437fdcb3b535a729c83d4ff001c31a28dfde4147635756e8c27971' },
  { path: 'media/src/replies.rs', sha256: 'ccdcb7f3d3b901afa3aae2f628609de479693c7179c6916a6c556af5886adeb8' },
  { path: 'media/src/server.rs', sha256: '25bd1feb1e773344c2a0f5bc660eae5de23bd940de75c362f2a3c53221209135' },
  { path: 'media/src/store.rs', sha256: '000f3a79acdb1c213ad9503d461c28f8573baa0f4501addc972cf17ef5e87aa1' },
  { path: 'media/src/timeline.rs', sha256: '48be1f8e08895a35a41c4bea2d99f59384523541fd024826f65acafdb9ac7310' },
  { path: 'LICENSE', sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30' },
  { path: 'src/cli/install/media-notices.txt', sha256: '26c332ecf5ecee82d4557f1d794cec952da08dd5c9f4c2b3a1f73fd75fb79172' },
]

export type MediaTarget = 'aarch64-apple-darwin' | 'x86_64-unknown-linux-gnu'

/** Where retest-media is built, and why only there. */
export const mediaMachines: string = 'retest-media records the screens of phone and Mac apps, which Retest runs on macOS arm64 and Linux x64. Web apps and Electron apps record without it.'

export function mediaTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): MediaTarget | undefined {
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin'
  if (platform === 'linux' && arch === 'x64') return 'x86_64-unknown-linux-gnu'
  return undefined
}

/** The media binary's file name, the name Cargo builds it under. */
export const mediaExecutable: string = 'retest-media'

/** No publisher artifact has been released and checked. An absent checksum is a refusal, never trust on first use. */
export type MediaPrebuiltPin = { readonly target: MediaTarget; readonly version: string; readonly protocol: number; readonly sourceDigest: string; readonly sha256: string; readonly size: number; readonly url: string }
export const mediaPrebuiltPins: readonly MediaPrebuiltPin[] = []
