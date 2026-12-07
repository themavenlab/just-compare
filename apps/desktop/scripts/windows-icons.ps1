param(
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
$source = [Drawing.Image]::FromFile($SourcePath)
try {
    New-Item -ItemType Directory -Path $DestinationPath -Force | Out-Null
    $assets = @(
        @{ Name = "StoreLogo.png"; Size = 50 },
        @{ Name = "Square44x44Logo.png"; Size = 44 },
        @{ Name = "Square150x150Logo.png"; Size = 150 }
    )
    # Windows uses these qualified assets instead of adding a taskbar backplate.
    foreach ($size in @(16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256)) {
        foreach ($form in @("", "_altform-unplated", "_altform-lightunplated")) {
            $assets += @{ Name = "Square44x44Logo.targetsize-$size$form.png"; Size = $size }
        }
    }
    foreach ($asset in $assets) {
        $image = New-Object Drawing.Bitmap $asset.Size, $asset.Size
        $graphics = [Drawing.Graphics]::FromImage($image)
        $attributes = New-Object Drawing.Imaging.ImageAttributes
        try {
            $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
            $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $attributes.SetWrapMode([Drawing.Drawing2D.WrapMode]::TileFlipXY)
            $rectangle = New-Object Drawing.Rectangle 0, 0, $asset.Size, $asset.Size
            $graphics.DrawImage($source, $rectangle, 0, 0, $source.Width, $source.Height, [Drawing.GraphicsUnit]::Pixel, $attributes)
            $image.Save((Join-Path $DestinationPath $asset.Name), [Drawing.Imaging.ImageFormat]::Png)
        } finally {
            $attributes.Dispose()
            $graphics.Dispose()
            $image.Dispose()
        }
    }
} finally {
    $source.Dispose()
}
