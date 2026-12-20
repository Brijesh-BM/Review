# Converts Real-ESRGAN realesr-general-x4v3.pth (github.com/xinntao/Real-ESRGAN, release v0.2.5.0) to ncnn with pnnx.
# Usage: python convert-general-x4v3.py realesr-general-x4v3.pth <outdir>; then in <outdir>/gx4.ncnn.param rename blob in0 -> data and out0 -> output.
import sys, torch, torch.nn as nn, torch.nn.functional as F
class SRVGGNetCompact(nn.Module):
    def __init__(s, num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=32, upscale=4):
        super().__init__(); s.upscale = upscale; s.body = nn.ModuleList()
        s.body.append(nn.Conv2d(num_in_ch, num_feat, 3, 1, 1)); s.body.append(nn.PReLU(num_parameters=num_feat))
        for _ in range(num_conv):
            s.body.append(nn.Conv2d(num_feat, num_feat, 3, 1, 1)); s.body.append(nn.PReLU(num_parameters=num_feat))
        s.body.append(nn.Conv2d(num_feat, num_out_ch * upscale * upscale, 3, 1, 1)); s.upsampler = nn.PixelShuffle(upscale)
    def forward(s, x):
        out = x
        for m in s.body: out = m(out)
        out = s.upsampler(out)
        return out + F.interpolate(x, scale_factor=s.upscale, mode='nearest')
pth, outdir = sys.argv[1], sys.argv[2]
sd = torch.load(pth, map_location='cpu', weights_only=True); sd = sd.get('params_ema', sd.get('params', sd))
m = SRVGGNetCompact(); m.load_state_dict(sd, strict=True); m.eval()
import pnnx
x = torch.rand(1, 3, 64, 64); x2 = torch.rand(1, 3, 96, 80)
pnnx.export(m, outdir + '/gx4.pt', (x,), (x2,), fp16=True)
