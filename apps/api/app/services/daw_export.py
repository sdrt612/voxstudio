from __future__ import annotations

import io
import math
import uuid
import zipfile
from collections.abc import Awaitable, Callable
from xml.etree import ElementTree as ET

from vox_contracts import TimelineJSON

AssetLoader = Callable[[str], Awaitable[bytes]]


def _db_to_linear(db: float) -> float:
    return math.pow(10.0, db / 20.0)


def _escape_rpp_str(value: str) -> str:
    return value.replace("\\", "/").replace('"', "'")


def export_reaper_rpp(
    timeline: TimelineJSON,
    asset_filenames: dict[str, str],
    project_title: str = "VoxStudio Project",
) -> str:
    """Export a TimelineJSON into a valid REAPER .rpp project referencing 48kHz/24bit WAV stems."""
    sample_rate = timeline.sample_rate or 48000
    lines: list[str] = [
        '<REAPER_PROJECT 0.1 "7.0/linux64" 1700000000',
        f'  RIPPLE {1 if timeline.is_magnetic else 0}',
        f'  SAMPLERATE {sample_rate} 1 0',
        f'  RECORD_PATH "audio" ""',
        f'  <NOTES 0 2',
        f'    |{project_title}',
        '  >',
    ]

    for idx, track in enumerate(timeline.tracks, start=1):
        track_gain = _db_to_linear(track.gain_db)
        mute_flag = 1 if track.muted else 0
        solo_flag = 1 if track.solo else 0
        lines.extend(
            [
                f'  <TRACK {{{uuid.uuid5(uuid.NAMESPACE_DNS, track.track_id)}}}',
                f'    NAME "{_escape_rpp_str(track.name)}"',
                f'    VOLPAN {track_gain:.6f} 0 -1 -1 1',
                f'    MUTESOLO {mute_flag} {solo_flag} 0',
                f'    MAINSEND 1 0',
            ]
        )

        for clip in track.clips:
            pos_s = clip.start_ms / 1000.0
            len_s = clip.duration_ms / 1000.0
            soffs_s = clip.source_offset_ms / 1000.0
            fade_in_s = clip.fade_in_ms / 1000.0
            fade_out_s = clip.fade_out_ms / 1000.0
            clip_gain = _db_to_linear(clip.gain_db)
            rel_file = asset_filenames.get(clip.media_asset_id, f"audio/{clip.media_asset_id}.wav")
            clip_name = _escape_rpp_str(clip.linked_line_id or clip.clip_id)

            lines.extend(
                [
                    '    <ITEM',
                    f'      POSITION {pos_s:.6f}',
                    f'      LENGTH {len_s:.6f}',
                    f'      NAME "{clip_name}"',
                    f'      VOLPAN {clip_gain:.6f} 0 1 -1',
                    f'      SOFFS {soffs_s:.6f}',
                    f'      FADEIN 1 {fade_in_s:.6f} 0 1 0 0 0',
                    f'      FADEOUT 1 {fade_out_s:.6f} 0 1 0 0 0',
                    f'      IGUID {{{uuid.uuid5(uuid.NAMESPACE_DNS, f"{idx}:{clip.clip_id}")}}}',
                    '      <SOURCE WAVE',
                    f'        FILE "{_escape_rpp_str(rel_file)}"',
                    '      >',
                ]
            )
            if clip.volume_envelope:
                lines.append('      <VOLENV2')
                lines.append('        ACT 1 -1')
                for pt in sorted(clip.volume_envelope, key=lambda p: p.offset_ms):
                    lines.append(f'        PT {pt.offset_ms / 1000.0:.6f} {_db_to_linear(pt.gain_db):.6f} 0')
                lines.append('      >')
            lines.append('    >')

        lines.append('  >')

    lines.append('>')
    return "\n".join(lines) + "\n"


def export_audition_sesx(
    timeline: TimelineJSON,
    asset_filenames: dict[str, str],
    project_title: str = "VoxStudio Project",
) -> str:
    """Export a TimelineJSON into a valid Adobe Audition .sesx XML session."""
    sample_rate = timeline.sample_rate or 48000
    bit_depth = timeline.bit_depth or 24

    total_ms = 0
    for track in timeline.tracks:
        for clip in track.clips:
            total_ms = max(total_ms, clip.start_ms + clip.duration_ms)
    duration_samples = max(sample_rate, int(round(total_ms * sample_rate / 1000.0)))

    root = ET.Element("sesx", {"version": "1.9"})
    session = ET.SubElement(
        root,
        "session",
        {
            "appBuild": "24.0.0",
            "appVersion": "24.0",
            "audioChannelType": "stereo",
            "bitDepth": str(bit_depth),
            "duration": str(duration_samples),
            "sampleRate": str(sample_rate),
            "name": project_title,
        },
    )
    tracks_el = ET.SubElement(session, "tracks")
    files_el = ET.SubElement(root, "files")

    file_id_map: dict[str, str] = {}
    next_file_id = 1
    for asset_id, rel_path in sorted(asset_filenames.items()):
        fid = str(next_file_id)
        next_file_id += 1
        file_id_map[asset_id] = fid
        ET.SubElement(
            files_el,
            "file",
            {
                "id": fid,
                "relativePath": rel_path,
                "mediaHandler": "AmioWav",
                "sampleRate": str(sample_rate),
                "bitDepth": str(bit_depth),
            },
        )

    for t_idx, track in enumerate(timeline.tracks, start=1):
        t_el = ET.SubElement(
            tracks_el,
            "audioTrack",
            {
                "id": str(1000 + t_idx),
                "index": str(t_idx),
                "audioChannelType": "stereo",
                "muted": "true" if track.muted else "false",
                "solo": "true" if track.solo else "false",
            },
        )
        params_el = ET.SubElement(t_el, "trackParameters", {"trackHeight": "100"})
        name_el = ET.SubElement(params_el, "name")
        name_el.text = track.name
        audio_el = ET.SubElement(t_el, "trackAudioParameters")
        ET.SubElement(audio_el, "trackOutput", {"outputID": "10000", "type": "trackID"})
        ET.SubElement(
            audio_el,
            "volume",
            {"value": f"{_db_to_linear(track.gain_db):.6f}"},
        )

        for c_idx, clip in enumerate(track.clips, start=1):
            start_pt = int(round(clip.start_ms * sample_rate / 1000.0))
            dur_pt = max(1, int(round(clip.duration_ms * sample_rate / 1000.0)))
            src_in = int(round(clip.source_offset_ms * sample_rate / 1000.0))
            fade_in_pt = int(round(clip.fade_in_ms * sample_rate / 1000.0))
            fade_out_pt = int(round(clip.fade_out_ms * sample_rate / 1000.0))
            fid = file_id_map.get(clip.media_asset_id, "1")

            clip_el = ET.SubElement(
                t_el,
                "audioClip",
                {
                    "clipAutoCrossfade": "true",
                    "endPoint": str(start_pt + dur_pt),
                    "fileID": fid,
                    "id": str(c_idx),
                    "name": clip.linked_line_id or clip.clip_id,
                    "sourceInPoint": str(src_in),
                    "sourceOutPoint": str(src_in + dur_pt),
                    "startPoint": str(start_pt),
                },
            )
            ET.SubElement(
                clip_el,
                "fadeIn",
                {"crossFadeLinkType": "linkedAsymmetric", "endPoint": str(fade_in_pt), "shape": "cosine", "startPoint": "0", "type": "cosine"},
            )
            ET.SubElement(
                clip_el,
                "fadeOut",
                {
                    "crossFadeLinkType": "linkedAsymmetric",
                    "endPoint": str(dur_pt),
                    "shape": "cosine",
                    "startPoint": str(max(0, dur_pt - fade_out_pt)),
                    "type": "cosine",
                },
            )
            comp = ET.SubElement(clip_el, "component", {"componentID": "Audition.Fader", "name": "volume"})
            ET.SubElement(
                comp,
                "parameter",
                {"index": "0", "name": "volume", "parameterValue": f"{_db_to_linear(clip.gain_db):.6f}"},
            )

    ET.indent(root, space="  ")
    return '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n' + ET.tostring(
        root, encoding="unicode"
    ) + "\n"


async def export_daw_bundle_zip(
    timeline: TimelineJSON,
    asset_loader: AssetLoader,
    *,
    project_title: str = "VoxStudio Project",
    include_rpp: bool = True,
    include_sesx: bool = True,
) -> tuple[bytes, str | None, str | None]:
    """Bundle 48kHz/24bit WAV stems together with .rpp and/or .sesx session files into a ZIP."""
    unique_ids: list[str] = []
    seen: set[str] = set()
    for track in timeline.tracks:
        for clip in track.clips:
            if clip.media_asset_id not in seen:
                seen.add(clip.media_asset_id)
                unique_ids.append(clip.media_asset_id)

    asset_filenames = {aid: f"audio/{aid}.wav" for aid in unique_ids}
    rpp_text = (
        export_reaper_rpp(timeline, asset_filenames, project_title=project_title)
        if include_rpp
        else None
    )
    sesx_text = (
        export_audition_sesx(timeline, asset_filenames, project_title=project_title)
        if include_sesx
        else None
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        for aid in unique_ids:
            wav_bytes = await asset_loader(aid)
            zf.writestr(asset_filenames[aid], wav_bytes)
        if rpp_text is not None:
            zf.writestr("project.rpp", rpp_text.encode("utf-8"))
        if sesx_text is not None:
            zf.writestr("project.sesx", sesx_text.encode("utf-8"))

    return buf.getvalue(), rpp_text, sesx_text
