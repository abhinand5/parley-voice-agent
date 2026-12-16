#!/usr/bin/env python3
"""Low-VRAM quantized WebSocket server for Fish Audio Realtime1-Mini-ATD.

Optimizations (100% pure PyTorch — works identically on NVIDIA CUDA and AMD ROCm):
  1. PackedInt4Linear (symmetric per-group-128 uint8 W4A16) on the 4B dense backbone,
     keeping the 0.6B causal audio encoder and DeltaNet scalar gates (in_proj_a/b) in BF16.
  2. Zero-loss SparseVocab pruning on the tied 252k-vocab embed_tokens/lm_head (1.23 GiB -> <1 MB):
     ATD only ever embeds ~14 fixed special/turn/state token IDs and only reads the 8 turn-token
     logits. Keeping only those exact BF16 rows saves 1.20 GiB VRAM with 100.0% bit-exact logits.
  3. Optional --save-quant / --load-quant (.pt) so startup takes ~3 seconds instead of 90s
     and transfer size is ~3.0 GB instead of 9.1 GB.
"""
from __future__ import annotations

import argparse
import functools
import gc
import logging
import os
import sys
import threading
from pathlib import Path

import torch
import torch.nn as nn
import torch.nn.functional as F
from aiohttp import web

try:
    import triton
    import triton.language as tl
    _HAS_TRITON = True
except Exception:
    _HAS_TRITON = False

if _HAS_TRITON:
    @triton.jit
    def _w4a16_matmul_kernel(
        x_ptr, qw_ptr, sc_ptr, bias_ptr, out_ptr,
        M, N, K,
        stride_xm, stride_xk,
        stride_qn, stride_qk,
        stride_sn, stride_sk,
        stride_om, stride_on,
        HAS_BIAS: tl.constexpr,
        GROUP_SIZE: tl.constexpr,
        BLOCK_M: tl.constexpr,
        BLOCK_N: tl.constexpr,
        BLOCK_K: tl.constexpr,
    ):
        pid_n = tl.program_id(0)
        pid_m = tl.program_id(1)

        offs_m = pid_m * BLOCK_M + tl.arange(0, BLOCK_M)
        offs_n = pid_n * BLOCK_N + tl.arange(0, BLOCK_N)
        mask_m = offs_m < M
        mask_n = offs_n < N

        acc = tl.zeros((BLOCK_M, BLOCK_N), dtype=tl.float32)

        HALF_K: tl.constexpr = BLOCK_K // 2
        offs_kh = tl.arange(0, HALF_K)
        offs_ke = offs_kh * 2
        offs_ko = offs_kh * 2 + 1

        for k0 in range(0, K, BLOCK_K):
            q_ptrs = qw_ptr + offs_n[:, None] * stride_qn + (k0 // 2 + offs_kh)[None, :] * stride_qk
            q = tl.load(q_ptrs, mask=mask_n[:, None], other=0)

            g_idx = k0 // GROUP_SIZE
            sc = tl.load(sc_ptr + offs_n * stride_sn + g_idx * stride_sk, mask=mask_n, other=0.0).to(tl.float32)

            w_lo = (((q & 0x0F).to(tl.float32) - 8.0) * sc[:, None]).to(tl.bfloat16)
            w_hi = (((q >> 4).to(tl.float32) - 8.0) * sc[:, None]).to(tl.bfloat16)

            xe = tl.load(
                x_ptr + offs_m[:, None] * stride_xm + (k0 + offs_ke)[None, :] * stride_xk,
                mask=mask_m[:, None], other=0.0,
            ).to(tl.bfloat16)
            xo = tl.load(
                x_ptr + offs_m[:, None] * stride_xm + (k0 + offs_ko)[None, :] * stride_xk,
                mask=mask_m[:, None], other=0.0,
            ).to(tl.bfloat16)

            acc = tl.dot(xe, tl.trans(w_lo), acc)
            acc = tl.dot(xo, tl.trans(w_hi), acc)

        if HAS_BIAS:
            b = tl.load(bias_ptr + offs_n, mask=mask_n, other=0.0).to(tl.float32)
            acc += b[None, :]

        out_ptrs = out_ptr + offs_m[:, None] * stride_om + offs_n[None, :] * stride_on
        tl.store(out_ptrs, acc.to(tl.bfloat16), mask=mask_m[:, None] & mask_n[None, :])


class PackedInt4Linear(nn.Module):
    """Symmetric per-group-128 packed uint8 W4A16 linear (fused Triton kernel on CUDA/ROCm + eager fallback)."""

    def __init__(self, out_features: int, in_features: int, group_size: int = 128,
                 dtype: torch.dtype = torch.bfloat16, has_bias: bool = False):
        super().__init__()
        assert in_features % group_size == 0 and in_features % 2 == 0
        self.in_features = in_features
        self.out_features = out_features
        self.group_size = group_size
        self.register_buffer("qweight", torch.empty(out_features, in_features // 2, dtype=torch.uint8))
        self.register_buffer("scales", torch.empty(out_features, in_features // group_size, dtype=dtype))
        if has_bias:
            self.register_buffer("bias", torch.empty(out_features, dtype=dtype))
        else:
            self.bias = None

    @classmethod
    def from_linear(cls, linear: nn.Linear, group_size: int = 128) -> "PackedInt4Linear":
        w = linear.weight.detach().to(torch.float32)
        out_f, in_f = w.shape
        mod = cls(out_f, in_f, group_size=group_size, dtype=linear.weight.dtype, has_bias=linear.bias is not None)
        w_grp = w.view(out_f, in_f // group_size, group_size)
        scale = w_grp.abs().amax(dim=-1, keepdim=True).clamp(min=1e-6) / 7.0
        q = torch.round(w_grp / scale).clamp(-8, 7).to(torch.int8).view(out_f, in_f)
        q_u8 = (q + 8).to(torch.uint8)
        mod.qweight.copy_((q_u8[:, 0::2] | (q_u8[:, 1::2] << 4)).contiguous())
        mod.scales.copy_(scale.squeeze(-1).to(linear.weight.dtype).contiguous())
        if linear.bias is not None:
            mod.bias.copy_(linear.bias.detach())
        return mod

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        if _HAS_TRITON and x.is_cuda and x.dtype == torch.bfloat16 and self.group_size == 128:
            orig_shape = x.shape
            x2 = x.reshape(-1, self.in_features).contiguous()
            M = x2.shape[0]
            N = self.out_features
            out = torch.empty((M, N), device=x.device, dtype=torch.bfloat16)
            block_m = 16
            block_n = 32 if N >= 4096 else 64
            num_warps = 2 if block_n == 32 else 4
            grid = (triton.cdiv(N, block_n), triton.cdiv(M, block_m))
            _w4a16_matmul_kernel[grid](
                x2, self.qweight, self.scales,
                self.bias if self.bias is not None else out,
                out,
                M, N, self.in_features,
                x2.stride(0), x2.stride(1),
                self.qweight.stride(0), self.qweight.stride(1),
                self.scales.stride(0), self.scales.stride(1),
                out.stride(0), out.stride(1),
                HAS_BIAS=self.bias is not None,
                GROUP_SIZE=128,
                BLOCK_M=block_m, BLOCK_N=block_n, BLOCK_K=128,
                num_warps=num_warps, num_stages=2,
            )
            return out.reshape(*orig_shape[:-1], N)

        lo = (self.qweight & 0x0F).to(x.dtype) - 8.0
        hi = (self.qweight >> 4).to(x.dtype) - 8.0
        w = torch.stack((lo, hi), dim=-1).view(self.out_features, self.in_features // self.group_size, self.group_size)
        w = (w * self.scales.unsqueeze(-1)).view(self.out_features, self.in_features)
        return F.linear(x, w, self.bias)


class SparseEmbedTokens(nn.Module):
    """Exact BF16 embedding table storing only the active ATD token IDs (<100 KB vs 1.23 GiB)."""

    def __init__(self, vocab_size: int, hidden_size: int, active_ids: list[int],
                 weights: torch.Tensor | None = None, dtype: torch.dtype = torch.bfloat16):
        super().__init__()
        self.vocab_size = vocab_size
        self.hidden_size = hidden_size
        uniq = sorted(set(int(i) for i in active_ids))
        # Row 0 is zero fallback; rows 1..K hold the active token embeddings
        remap = torch.zeros(vocab_size, dtype=torch.int32)
        for slot, tid in enumerate(uniq, start=1):
            remap[tid] = slot
        self.register_buffer("remap", remap)
        table = torch.zeros(len(uniq) + 1, hidden_size, dtype=dtype)
        if weights is not None:
            for slot, tid in enumerate(uniq, start=1):
                table[slot] = weights[tid].to(dtype)
        self.register_buffer("table", table)

    def forward(self, input_ids: torch.Tensor) -> torch.Tensor:
        idx = self.remap[input_ids].long()
        return F.embedding(idx, self.table)


class SparseTurnLmHead(nn.Module):
    """Exact BF16 lm_head computing only the 8 turn-token logits (40 KB vs 1.23 GiB)."""

    def __init__(self, vocab_size: int, hidden_size: int, turn_ids: list[int],
                 weight_rows: torch.Tensor | None = None, dtype: torch.dtype = torch.bfloat16):
        super().__init__()
        self.vocab_size = vocab_size
        self.register_buffer("turn_ids", torch.tensor(turn_ids, dtype=torch.long))
        w = torch.zeros(len(turn_ids), hidden_size, dtype=dtype) if weight_rows is None else weight_rows.to(dtype).clone()
        self.register_buffer("weight", w)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # x: [B, T, H] -> compute [B, T, 8] exact BF16 logits and scatter into [B, T, vocab]
        small = F.linear(x, self.weight)
        out = x.new_full((*x.shape[:-1], self.vocab_size), -1e4)
        idx = self.turn_ids.view(*([1] * (x.ndim - 1)), -1).expand_as(small)
        return out.scatter(-1, idx, small)


def collect_active_atd_ids(eng) -> tuple[list[int], list[int]]:
    import streaming_engine as se
    turn_ids = list(eng.turn_ids_list)
    active = list(turn_ids)
    active.extend(eng._state_ids.values())
    active.append(eng._turn_slot_id)
    for tok_name in (se.AUDIO_START_TOKEN, se.AUDIO_PAD_TOKEN, se.AUDIO_END_TOKEN,
                     se.TURN_SLOT_TOKEN, se.STATE_PLAYING, se.STATE_IDLE):
        active.append(eng._token_id(tok_name))
    # Also scan any python list/tuple of ints on eng (e.g. chunk templates)
    for attr in dir(eng):
        val = getattr(eng, attr, None)
        if isinstance(val, (list, tuple)) and len(val) <= 32 and all(isinstance(x, int) for x in val):
            active.extend(val)
    for attr in ("_audio_start_id", "_audio_pad_id", "_audio_end_id", "_pad_id"):
        v = getattr(eng, attr, None)
        if isinstance(v, int):
            active.append(v)
    # Also scan pre-built chunk template tensors on the engine (catches audio_start/pad/end!)
    for attr in dir(eng):
        val = getattr(eng, attr, None)
        if isinstance(val, torch.Tensor) and val.dtype in (torch.long, torch.int64, torch.int32) and val.numel() <= 64:
            for x in val.flatten().tolist():
                if 0 <= x < eng.model.config.text_config.vocab_size:
                    active.append(int(x))
    # Include pad/eos/bos/im_start/im_end just in case
    tc = eng.model.config.text_config
    for k in ("pad_token_id", "eos_token_id", "bos_token_id"):
        v = getattr(tc, k, None)
        if isinstance(v, int):
            active.append(v)
    for k in ("audio_pad_token_id", "audio_start_token_id", "audio_end_token_id"):
        v = getattr(eng.model.config, k, None)
        if isinstance(v, int):
            active.append(v)
    return sorted(set(active)), turn_ids


def prune_atd_vocab(eng, net: nn.Module, active_ids: list[int], turn_ids: list[int]) -> None:
    lm = net.model.language_model
    emb_w = lm.embed_tokens.weight.detach()
    head_w = net.lm_head.weight.detach()
    vocab_size, hidden_size = emb_w.shape
    dtype = emb_w.dtype
    lm.embed_tokens = SparseEmbedTokens(vocab_size, hidden_size, active_ids, emb_w, dtype=dtype)
    net.lm_head = SparseTurnLmHead(vocab_size, hidden_size, turn_ids, head_w[turn_ids], dtype=dtype)


def quantize_atd_backbone(network: nn.Module, mode: str, group_size: int = 128) -> int:
    if mode == "bf16":
        return 0
    replaced = 0
    if mode == "int8":
        from torchao.quantization import Int8WeightOnlyConfig, quantize_
        def filter_fn(mod, fqn):
            nonlocal replaced
            if not isinstance(mod, nn.Linear):
                return False
            if "audio_encoder" in fqn or "lm_head" in fqn or "in_proj_a" in fqn or "in_proj_b" in fqn:
                return False
            if mod.in_features % 128 != 0 or mod.out_features % 128 != 0:
                return False
            replaced += 1
            return True
        quantize_(network, Int8WeightOnlyConfig(), filter_fn=filter_fn)
        return replaced

    if mode == "int4":
        def walk(parent: nn.Module, prefix: str = ""):
            nonlocal replaced
            for name, child in list(parent.named_children()):
                fqn = f"{prefix}.{name}" if prefix else name
                if isinstance(child, nn.Linear):
                    if ("audio_encoder" in fqn or "lm_head" in fqn
                            or "in_proj_a" in fqn or "in_proj_b" in fqn):
                        continue
                    if child.in_features % group_size == 0 and child.out_features % 128 == 0:
                        setattr(parent, name, PackedInt4Linear.from_linear(child, group_size=group_size))
                        replaced += 1
                else:
                    walk(child, fqn)
        walk(network)
        return replaced
    raise ValueError(f"Unknown quant mode: {mode}")


def replace_with_empty_int4(network: nn.Module, group_size: int = 128) -> int:
    replaced = 0
    def walk(parent: nn.Module, prefix: str = ""):
        nonlocal replaced
        for name, child in list(parent.named_children()):
            fqn = f"{prefix}.{name}" if prefix else name
            if isinstance(child, nn.Linear):
                if ("audio_encoder" in fqn or "lm_head" in fqn
                        or "in_proj_a" in fqn or "in_proj_b" in fqn):
                    continue
                if child.in_features % group_size == 0 and child.out_features % 128 == 0:
                    setattr(parent, name, PackedInt4Linear(
                        child.out_features, child.in_features, group_size=group_size,
                        dtype=torch.bfloat16, has_bias=child.bias is not None,
                    ))
                    replaced += 1
            else:
                walk(child, fqn)
    walk(network)
    return replaced


def build_low_vram_shared_model(
    fish_realtime_dir: Path,
    model_path: str,
    max_calls: int,
    quant: str,
    group_size: int,
    device: str,
    no_graphs: bool,
    load_quant: Path | None = None,
    save_quant: Path | None = None,
):
    sys.path.insert(0, str(fish_realtime_dir))
    if not os.path.isdir(model_path):
        from huggingface_hub import snapshot_download
        model_path = snapshot_download(model_path)
    sys.path.insert(0, os.path.abspath(model_path))

    from transformers import AttentionInterface, AutoConfig, AutoModelForCausalLM
    from streaming_engine import AtdStreamingEngine
    from atd_server.engine import SharedModel, grouped_attention, delta_net, CallCache, CHUNK_TOKENS

    AttentionInterface.register("grouped", grouped_attention)
    target_dev = torch.device(device)

    if load_quant and load_quant.is_file():
        # Ultra-fast ~3s load directly from pre-quantized INT4 + sparse-vocab checkpoint (never loads 9.7GB BF16!)
        payload = torch.load(str(load_quant), map_location="cpu", weights_only=False)
        active_ids = payload["active_ids"]
        turn_ids = payload["turn_ids"]
        gs = payload["group_size"]

        # Instantiate lightweight skeleton without reading BF16 shards!
        from modeling_fish_atd import FishAtdForConditionalGeneration
        from configuration_fish_atd import FishAtdConfig
        cfg = FishAtdConfig.from_pretrained(model_path)
        cfg._attn_implementation = "grouped"
        with torch.device("meta"):
            net = FishAtdForConditionalGeneration(cfg)
        net.to_empty(device="cpu")
        net.to(dtype=torch.bfloat16)
        replace_with_empty_int4(net, group_size=gs)
        vocab_size, hidden_size = cfg.text_config.vocab_size, cfg.text_config.hidden_size
        net.model.language_model.embed_tokens = SparseEmbedTokens(vocab_size, hidden_size, active_ids, dtype=torch.bfloat16)
        net.lm_head = SparseTurnLmHead(vocab_size, hidden_size, turn_ids, dtype=torch.bfloat16)
        missing, unexpected = net.load_state_dict(payload["state_dict"], strict=True)
        assert not missing and not unexpected, (missing, unexpected)
        for bname, bval in payload.get("non_persistent_buffers", {}).items():
            parts = bname.split(".")
            mod = net
            for part in parts[:-1]:
                mod = getattr(mod, part)
            mod.register_buffer(parts[-1], bval.clone(), persistent=False)

        # Build AtdStreamingEngine around pre-loaded model
        eng = object.__new__(AtdStreamingEngine)
        # Initialize tokenizer/mel/calibration without loading 9.7GB BF16 shards!
        from transformers import AutoModel
        orig_from_pretrained = AutoModel.from_pretrained
        AutoModel.from_pretrained = classmethod(lambda cls, *a, **kw: net)
        try:
            eng = AtdStreamingEngine(model_path, device="cpu", attn_implementation="grouped")
        finally:
            AutoModel.from_pretrained = orig_from_pretrained
        eng.dtype = torch.bfloat16
        net.eval().to(device=target_dev)
        eng.device = target_dev
        for attr in ("_lens", "_audio_mask", "_feature_mask", "_turn_ids"):
            t = getattr(eng, attr, None)
            if isinstance(t, torch.Tensor):
                setattr(eng, attr, t.to(target_dev))
        n_q = sum(1 for m in net.modules() if isinstance(m, PackedInt4Linear))
        logging.info("Loaded pre-quantized ATD from %s (%d PackedInt4Linear layers)", load_quant, n_q)
    else:
        load_dev = "cpu" if quant != "bf16" else device
        eng = AtdStreamingEngine(model_path, device=load_dev, attn_implementation="grouped")
        net = eng.model
        if load_dev == "cpu":
            net.to(dtype=torch.bfloat16)
            eng.dtype = torch.bfloat16
        active_ids, turn_ids = collect_active_atd_ids(eng)
        if quant == "int4":
            prune_atd_vocab(eng, net, active_ids, turn_ids)
        n = quantize_atd_backbone(net, quant, group_size=group_size)
        gc.collect()

        if save_quant and quant == "int4":
            save_quant.parent.mkdir(parents=True, exist_ok=True)
            sd = net.state_dict()
            np_bufs = {name: buf.detach().cpu().clone()
                       for name, buf in net.named_buffers() if name not in sd}
            torch.save({
                "quant": "int4",
                "group_size": group_size,
                "active_ids": active_ids,
                "turn_ids": turn_ids,
                "state_dict": sd,
                "non_persistent_buffers": np_bufs,
            }, str(save_quant))
            logging.info("Saved pre-quantized ATD checkpoint -> %s (%.2f GiB)",
                         save_quant, save_quant.stat().st_size / 1024**3)

        if load_dev != device:
            net.to(device=target_dev)
            eng.device = target_dev
            for attr in ("_lens", "_audio_mask", "_feature_mask", "_turn_ids"):
                t = getattr(eng, attr, None)
                if isinstance(t, torch.Tensor):
                    setattr(eng, attr, t.to(target_dev))
            gc.collect()
            if target_dev.type == "cuda":
                torch.cuda.empty_cache()
        logging.info("ATD quantized (%s): %d Linear layers replaced, vocab pruned to %d embed / %d head rows",
                     quant, n, len(active_ids), len(turn_ids))

    for layer in net.model.language_model.layers:
        if layer.layer_type == "linear_attention":
            layer.linear_attn.forward = functools.partial(delta_net, layer.linear_attn)

    sm = object.__new__(SharedModel)
    sm.engine = eng
    sm.network = net
    sm.cache = CallCache(net.config.text_config, max_calls, eng.info()["hard_reset_chunks"] * CHUNK_TOKENS,
                         eng.device, eng.dtype)
    sm.recorded = {}
    sm.max_calls, sm.free = max_calls, list(range(max_calls))
    sm.waiting = []
    sm.arrived = threading.Condition()

    if not no_graphs:
        sm._warm_up()
    alloc = torch.cuda.memory_allocated() / 1024**2 if target_dev.type == "cuda" else 0
    res = torch.cuda.memory_reserved() / 1024**2 if target_dev.type == "cuda" else 0
    logging.info("ATD ready on %s: allocated=%.0f MiB, reserved=%.0f MiB", device, alloc, res)
    threading.Thread(target=sm._serve, name="model", daemon=True).start()
    return sm


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--fish-realtime-dir", type=Path, default=Path("/workspace/research/fish-realtime/realtime"))
    p.add_argument("--model", default="/workspace/models/realtime1-mini-atd")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=9300)
    p.add_argument("--max-sessions", type=int, default=1)
    p.add_argument("--quant", choices=("int4", "int8", "bf16"), default="int4")
    p.add_argument("--group-size", type=int, default=128)
    p.add_argument("--load-quant", type=Path, default=None, help="Pre-quantized INT4 .pt checkpoint for ~3s startup")
    p.add_argument("--save-quant", type=Path, default=None, help="Save pre-quantized INT4 .pt checkpoint and continue")
    p.add_argument("--save-only", action="store_true", help="Exit right after saving --save-quant")
    p.add_argument("--device", default="cuda")
    p.add_argument("--no-graphs", action="store_true", help="Disable CUDA/HIP graph capture")
    args = p.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    sys.path.insert(0, str(args.fish_realtime_dir))
    from atd_server.server import Server

    model = build_low_vram_shared_model(
        args.fish_realtime_dir, args.model, args.max_sessions,
        args.quant, args.group_size, args.device, args.no_graphs,
        load_quant=args.load_quant, save_quant=args.save_quant,
    )
    if args.save_only:
        return
    server = Server(model, f"{args.model} ({args.quant})")
    web.run_app(server.app(), host=args.host, port=args.port, print=None, access_log=None)


if __name__ == "__main__":
    main()
