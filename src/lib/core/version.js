// SCI version description. Mirrors SCICompanion's SCIVersion struct (Util/Version.h):
// rather than a single "version number", a game is described by a bag of format traits
// that are detected from the resource map and resources themselves.

export const ResourceMapFormat = Object.freeze({ SCI0: 0, SCI0_LayoutSCI1: 1, SCI1: 2, SCI11: 3, SCI2: 4 });
export const ResourcePackageFormat = Object.freeze({ SCI0: 0, SCI1: 1, SCI11: 2, SCI2: 3 });
export const SoundFormat = Object.freeze({ SCI0: 0, SCI1: 1 });
export const CompressionFormat = Object.freeze({ SCI0: 0, SCI1: 1 });
export const ViewFormat = Object.freeze({ EGA: 0, VGA1: 1, VGA1_1: 2, VGA2: 3 });
export const PicFormat = Object.freeze({ EGA: 0, VGA1: 1, VGA1_1: 2, VGA2: 3 });
export const AudioVolumeName = Object.freeze({ None: 0, Aud: 1, Sfx: 2, Both: 3 });
export const MessageMapSource = Object.freeze({ Included: 0, MessageMap: 1, AltResMap: 2 });
export const AudioMapVersion = Object.freeze({ None: 0, FiveBytes: 1, SixBytes: 2, EightBytes: 3, SyncMapEarly: 4, SyncMapLate: 5 });
export const NativeResolution = Object.freeze({ Res320x200: 0, Res640x400: 1, Res640x480: 2 });
export const KernelSet = Object.freeze({ Provided: 0, SCI0SCI1: 1, SCI2: 2, SCI21: 3 });

const base = {
  MapFormat: ResourceMapFormat.SCI0,
  PackageFormat: ResourcePackageFormat.SCI0,
  SoundFormat: SoundFormat.SCI0,
  CompressionFormat: CompressionFormat.SCI0,
  HasPalette: false,
  ViewFormat: ViewFormat.EGA,
  PicFormat: PicFormat.EGA,
  GrayScaleCursors: false,
  lofsaOpcodeIsAbsolute: false,
  SeparateHeapResources: false,
  MainVocabResource: 0,
  DefaultVolumeFile: 1,
  HasOldSCI0ScriptHeader: false,
  sci11Palettes: false,
  AudioVolumeName: AudioVolumeName.None,
  SupportsMessages: false,
  MessageMapSource: MessageMapSource.Included,
  FontExtendedChars: false,
  HasSaidVocab: true,
  HasSyncResources: false,
  AudioMapResourceNumber: 65535,
  MainAudioMapVersion: AudioMapVersion.None,
  Base36AudioMapVersion: AudioMapVersion.None,
  AudioIsWav: false,
  DefaultResolution: NativeResolution.Res320x200,
  Kernels: KernelSet.Provided,
  IsExportWide: false,
  IsZeroExportValid: false,
  UsesPolygons: false,
};

const make = (overrides) => Object.freeze({ ...base, ...overrides });

export const sciVersion0 = make({});

export const sciVersion1_EarlyEGA = make({
  CompressionFormat: CompressionFormat.SCI1,
  HasPalette: true,
  lofsaOpcodeIsAbsolute: true,
  MainVocabResource: 900,
  DefaultVolumeFile: 0,
  FontExtendedChars: true,
});

export const sciVersion1_Early = make({
  SoundFormat: SoundFormat.SCI1,
  CompressionFormat: CompressionFormat.SCI1,
  HasPalette: true,
  ViewFormat: ViewFormat.VGA1,
  PicFormat: PicFormat.VGA1,
  lofsaOpcodeIsAbsolute: true,
  MainVocabResource: 900,
  DefaultVolumeFile: 0,
  FontExtendedChars: true,
  Kernels: KernelSet.SCI0SCI1,
  UsesPolygons: true,
});

export const sciVersion1_Mid = make({
  ...sciVersion1_Early,
  MapFormat: ResourceMapFormat.SCI1,
  PackageFormat: ResourcePackageFormat.SCI1,
  IsExportWide: true,
});

export const sciVersion1_Late = make({
  ...sciVersion1_Early,
  MapFormat: ResourceMapFormat.SCI1,
  PackageFormat: ResourcePackageFormat.SCI1,
  PicFormat: PicFormat.VGA1_1,
});

export const sciVersion1_1 = make({
  MapFormat: ResourceMapFormat.SCI11,
  PackageFormat: ResourcePackageFormat.SCI11,
  SoundFormat: SoundFormat.SCI1,
  CompressionFormat: CompressionFormat.SCI1,
  HasPalette: true,
  ViewFormat: ViewFormat.VGA1_1,
  PicFormat: PicFormat.VGA1_1,
  lofsaOpcodeIsAbsolute: true,
  SeparateHeapResources: true,
  MainVocabResource: 900,
  DefaultVolumeFile: 0,
  sci11Palettes: true,
  AudioVolumeName: AudioVolumeName.Aud,
  SupportsMessages: true,
  FontExtendedChars: true,
  HasSaidVocab: false,
  MainAudioMapVersion: AudioMapVersion.FiveBytes,
  Base36AudioMapVersion: AudioMapVersion.SyncMapEarly,
  Kernels: KernelSet.SCI0SCI1,
  UsesPolygons: true,
});

/** A mutable copy of a preset, for detection code to refine. */
export function cloneVersion(v) { return { ...v }; }

export function versionsEqual(a, b) {
  for (const k of Object.keys(base)) if (a[k] !== b[k]) return false;
  return true;
}

/** In SCI0-style maps, resources can simply be appended (many versions of one resource can coexist). */
export function isMapAppend(v) { return v.MapFormat < ResourceMapFormat.SCI1; }

export function getMaximumResourceNumber(v) {
  return v.SeparateHeapResources ? (v.PackageFormat >= ResourcePackageFormat.SCI2 ? 64999 : 16384) : 999;
}

/** Whether the palette is 256-colour VGA (as opposed to 16-colour EGA). */
export function isVGA(v) { return v.ViewFormat !== ViewFormat.EGA || v.PicFormat !== PicFormat.EGA; }

/** Short human readable label, e.g. "SCI0 (EGA)" or "SCI1.1 (VGA)". */
export function describeVersion(v) {
  let name;
  if (v.MapFormat === ResourceMapFormat.SCI11) name = 'SCI1.1';
  else if (v.MapFormat === ResourceMapFormat.SCI1) name = 'SCI1';
  else if (v.MapFormat === ResourceMapFormat.SCI2) name = 'SCI2';
  else if (v.CompressionFormat === CompressionFormat.SCI1 || v.SoundFormat === SoundFormat.SCI1) name = v.SoundFormat === SoundFormat.SCI1 ? 'SCI1 (early)' : 'SCI01';
  else name = 'SCI0';
  return `${name} ${isVGA(v) ? 'VGA' : 'EGA'}`;
}
