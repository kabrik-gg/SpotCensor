use std::env;
use std::fs;
use std::path::PathBuf;

const RT_ICON: u32 = 3;
const RT_GROUP_ICON: u32 = 14;
const LANG_EN_US: u32 = 0x0409;
const SUBDIR_FLAG: u32 = 0x8000_0000;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=assets/spotcensor.ico");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let (machine, reloc_type) = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("x86_64") => (0x8664u16, 0x0003u16),
        Ok("x86") => (0x014Cu16, 0x0007u16),
        Ok("aarch64") => (0xAA64u16, 0x0002u16),
        _ => return,
    };

    let manifest_dir = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let ico_path = manifest_dir.join("assets").join("spotcensor.ico");
    let ico = fs::read(&ico_path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", ico_path.display()));

    let payloads = build_icon_payloads(&ico);
    let (rsrc, reloc_offsets) = build_rsrc_section(&payloads);
    let coff = build_coff_object(machine, reloc_type, &rsrc, &reloc_offsets);

    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    let obj_path = out_dir.join("spotcensor_icon.o");
    fs::write(&obj_path, &coff)
        .unwrap_or_else(|e| panic!("failed to write {}: {e}", obj_path.display()));

    println!("cargo:rustc-link-arg-bin=SpotCensor={}", obj_path.display());
}

fn read_u16_le(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn read_u32_le(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

/// Parses `spotcensor.ico` and returns payloads ordered as `RT_ICON` (1..=N) followed by `RT_GROUP_ICON` (1).
fn build_icon_payloads(ico: &[u8]) -> Vec<Vec<u8>> {
    assert!(ico.len() >= 6, "invalid ICO: file too small");
    let reserved = read_u16_le(ico, 0);
    let icon_type = read_u16_le(ico, 2);
    let count = read_u16_le(ico, 4) as usize;
    assert!(reserved == 0 && icon_type == 1 && count >= 1, "invalid ICO header");

    let dir_end = 6usize
        .checked_add(count.checked_mul(16).expect("ICO count overflow"))
        .expect("ICO directory overflow");
    assert!(ico.len() >= dir_end, "invalid ICO: truncated directory");

    let mut payloads = Vec::with_capacity(count + 1);
    let mut group = Vec::with_capacity(6 + count * 14);
    group.extend_from_slice(&0u16.to_le_bytes());
    group.extend_from_slice(&1u16.to_le_bytes());
    group.extend_from_slice(&(count as u16).to_le_bytes());

    for i in 0..count {
        let entry_off = 6 + i * 16;
        let img_size = read_u32_le(ico, entry_off + 8) as usize;
        let img_off = read_u32_le(ico, entry_off + 12) as usize;
        let img_end = img_off
            .checked_add(img_size)
            .expect("ICO image offset overflow");
        assert!(img_size > 0 && img_end <= ico.len(), "invalid ICO image bounds");

        payloads.push(ico[img_off..img_end].to_vec());
        group.extend_from_slice(&ico[entry_off..entry_off + 12]);
        group.extend_from_slice(&((i + 1) as u16).to_le_bytes());
    }

    payloads.push(group);
    payloads
}

fn push_resource_dir(buf: &mut Vec<u8>, id_entries: u16) {
    buf.extend_from_slice(&0u32.to_le_bytes()); // Characteristics
    buf.extend_from_slice(&0u32.to_le_bytes()); // TimeDateStamp
    buf.extend_from_slice(&0u16.to_le_bytes()); // MajorVersion
    buf.extend_from_slice(&0u16.to_le_bytes()); // MinorVersion
    buf.extend_from_slice(&0u16.to_le_bytes()); // NumberOfNamedEntries
    buf.extend_from_slice(&id_entries.to_le_bytes());
}

fn push_dir_entry(buf: &mut Vec<u8>, id: u32, offset: u32, is_subdir: bool) {
    buf.extend_from_slice(&id.to_le_bytes());
    let encoded = if is_subdir { offset | SUBDIR_FLAG } else { offset };
    buf.extend_from_slice(&encoded.to_le_bytes());
}

/// Builds the `.rsrc` section bytes and returns the section-relative offsets needing ADDR32NB relocations.
fn build_rsrc_section(payloads: &[Vec<u8>]) -> (Vec<u8>, Vec<u32>) {
    let m = payloads.len();
    let n = m - 1;

    let dir_icon_off = 32u32;
    let dir_group_off = dir_icon_off + 16 + 8 * (n as u32);
    let lang_dirs_base = dir_group_off + 24;
    let data_entries_base = lang_dirs_base + 24 * (m as u32);
    let payloads_base = data_entries_base + 16 * (m as u32);

    let mut payload_offsets = Vec::with_capacity(m);
    let mut cur = payloads_base;
    for payload in payloads {
        payload_offsets.push(cur);
        let padded = (payload.len() as u32 + 3) & !3;
        cur += padded;
    }

    let mut rsrc = Vec::with_capacity(cur as usize);

    // Level 1: Root directory (RT_ICON=3 before RT_GROUP_ICON=14, sorted ascending).
    push_resource_dir(&mut rsrc, 2);
    push_dir_entry(&mut rsrc, RT_ICON, dir_icon_off, true);
    push_dir_entry(&mut rsrc, RT_GROUP_ICON, dir_group_off, true);

    // Level 2: RT_ICON entries (IDs 1..=N).
    push_resource_dir(&mut rsrc, n as u16);
    for i in 0..n {
        push_dir_entry(&mut rsrc, (i + 1) as u32, lang_dirs_base + (i as u32) * 24, true);
    }

    // Level 2: RT_GROUP_ICON entry (ID 1).
    push_resource_dir(&mut rsrc, 1);
    push_dir_entry(&mut rsrc, 1, lang_dirs_base + (n as u32) * 24, true);

    // Level 3: Language directories (en-US 0x0409).
    for k in 0..m {
        push_resource_dir(&mut rsrc, 1);
        push_dir_entry(&mut rsrc, LANG_EN_US, data_entries_base + (k as u32) * 16, false);
    }

    // Resource data entries; OffsetToData is relocated from section start via Symbol 0.
    let mut reloc_offsets = Vec::with_capacity(m);
    for (k, payload) in payloads.iter().enumerate() {
        let entry_off = data_entries_base + (k as u32) * 16;
        reloc_offsets.push(entry_off);
        rsrc.extend_from_slice(&payload_offsets[k].to_le_bytes()); // OffsetToData
        rsrc.extend_from_slice(&(payload.len() as u32).to_le_bytes()); // Size
        rsrc.extend_from_slice(&0u32.to_le_bytes()); // CodePage
        rsrc.extend_from_slice(&0u32.to_le_bytes()); // Reserved
    }

    // 4-byte aligned resource payloads.
    for payload in payloads {
        rsrc.extend_from_slice(payload);
        while !rsrc.len().is_multiple_of(4) {
            rsrc.push(0);
        }
    }

    (rsrc, reloc_offsets)
}

fn build_coff_object(
    machine: u16,
    reloc_type: u16,
    rsrc: &[u8],
    reloc_offsets: &[u32],
) -> Vec<u8> {
    let reloc_count = reloc_offsets.len();
    let ptr_raw_data = 60u32;
    let ptr_relocs = ptr_raw_data + (rsrc.len() as u32);
    let ptr_symtab = ptr_relocs + (reloc_count as u32) * 10;
    let total_size = (ptr_symtab as usize) + 18 + 4;

    let mut obj = Vec::with_capacity(total_size);

    // COFF File Header (20 bytes).
    obj.extend_from_slice(&machine.to_le_bytes());
    obj.extend_from_slice(&1u16.to_le_bytes()); // NumberOfSections
    obj.extend_from_slice(&0u32.to_le_bytes()); // TimeDateStamp
    obj.extend_from_slice(&ptr_symtab.to_le_bytes());
    obj.extend_from_slice(&1u32.to_le_bytes()); // NumberOfSymbols
    obj.extend_from_slice(&0u16.to_le_bytes()); // SizeOfOptionalHeader
    obj.extend_from_slice(&0u16.to_le_bytes()); // Characteristics

    // Section Header ".rsrc" (40 bytes).
    obj.extend_from_slice(b".rsrc\0\0\0");
    obj.extend_from_slice(&0u32.to_le_bytes()); // VirtualSize
    obj.extend_from_slice(&0u32.to_le_bytes()); // VirtualAddress
    obj.extend_from_slice(&(rsrc.len() as u32).to_le_bytes()); // SizeOfRawData
    obj.extend_from_slice(&ptr_raw_data.to_le_bytes()); // PointerToRawData
    obj.extend_from_slice(&ptr_relocs.to_le_bytes()); // PointerToRelocations
    obj.extend_from_slice(&0u32.to_le_bytes()); // PointerToLinenumbers
    obj.extend_from_slice(&(reloc_count as u16).to_le_bytes()); // NumberOfRelocations
    obj.extend_from_slice(&0u16.to_le_bytes()); // NumberOfLinenumbers
    obj.extend_from_slice(&0x4030_0040u32.to_le_bytes()); // CNT_INITIALIZED_DATA | ALIGN_4BYTES | MEM_READ

    // Section raw data.
    obj.extend_from_slice(rsrc);

    // Relocations (10 bytes each).
    for &va in reloc_offsets {
        obj.extend_from_slice(&va.to_le_bytes());
        obj.extend_from_slice(&0u32.to_le_bytes()); // SymbolTableIndex = 0 (.rsrc)
        obj.extend_from_slice(&reloc_type.to_le_bytes());
    }

    // Symbol Table Entry 0: ".rsrc" section symbol (18 bytes).
    obj.extend_from_slice(b".rsrc\0\0\0");
    obj.extend_from_slice(&0u32.to_le_bytes()); // Value
    obj.extend_from_slice(&1i16.to_le_bytes()); // SectionNumber (1-based)
    obj.extend_from_slice(&0u16.to_le_bytes()); // Type
    obj.push(3u8); // StorageClass = IMAGE_SYM_CLASS_STATIC
    obj.push(0u8); // NumberOfAuxSymbols

    // Empty String Table (4-byte size header).
    obj.extend_from_slice(&4u32.to_le_bytes());

    obj
}
