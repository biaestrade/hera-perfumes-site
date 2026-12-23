# Gera uma página em <slug>/index.html para cada arquivo landing/<slug>.json,
# a partir do index.html, para abrir em heraevodiaperfumes.com.br/<slug>
# (sem o # no endereço) com título, descrição e imagem de compartilhamento
# próprios daquela campanha.
#
# Pra criar uma landing page nova: copie landing/_modelo.json para
# landing/<slug>.json e preencha os campos — nenhum código novo é preciso.
# Esse gerador só troca as tags de título/descrição/compartilhamento; o
# conteúdo da página (produtos, textos, visual) é o mesmo site de sempre,
# programado à mão quando for o caso (como a seção #arquetipos).
#
# Roda sozinho no GitHub a cada mudança no index.html ou na pasta landing/
# (.github/workflows/landings.yml).
import json, pathlib, re

raiz = pathlib.Path(__file__).resolve().parent.parent
base = (raiz / 'index.html').read_text(encoding='utf-8')

CAMPOS_OBRIGATORIOS = ('titulo', 'descricao', 'imagem', 'alt')


def le_config(caminho):
    sem_comentarios = '\n'.join(
        linha for linha in caminho.read_text(encoding='utf-8').splitlines()
        if not linha.strip().startswith('//')
    )
    config = json.loads(sem_comentarios)
    faltando = [c for c in CAMPOS_OBRIGATORIOS if not config.get(c)]
    if faltando:
        raise ValueError(f'{caminho}: faltam os campos {faltando}')
    return config


def gera_pagina(slug, config):
    titulo, descricao, imagem, alt = (config[c] for c in CAMPOS_OBRIGATORIOS)
    html = re.sub(r'<head>', '<head>\n<base href="/">', base, count=1)
    html = html.replace(
        '<link rel="canonical" href="https://heraevodiaperfumes.com.br/"',
        f'<link rel="canonical" href="https://heraevodiaperfumes.com.br/{slug}"',
    )
    troca = {
        r'<title>[^<]*</title>': f'<title>{titulo}</title>',
        r'<meta name="description" content="[^"]*">': f'<meta name="description" content="{descricao}">',
        r'<meta property="og:title" content="[^"]*">': f'<meta property="og:title" content="{titulo}">',
        r'<meta property="og:description" content="[^"]*">': f'<meta property="og:description" content="{descricao}">',
        r'<meta property="og:url" content="[^"]*">': f'<meta property="og:url" content="https://heraevodiaperfumes.com.br/{slug}">',
        r'<meta property="og:image" content="[^"]*">': f'<meta property="og:image" content="https://heraevodiaperfumes.com.br/assets/compartilhar/{imagem}">',
        r'<meta property="og:image:alt" content="[^"]*">': f'<meta property="og:image:alt" content="{alt}">',
    }
    for padrao, troca_por in troca.items():
        html = re.sub(padrao, lambda m, t=troca_por: t, html, count=1)
    saida = raiz / slug / 'index.html'
    saida.parent.mkdir(exist_ok=True)
    saida.write_text(
        f'<!-- GERADO de index.html por ferramentas/gerar-landings.py: não edite aqui -->\n{html}',
        encoding='utf-8',
    )
    print('ok', saida)


for caminho in sorted((raiz / 'landing').glob('*.json')):
    if caminho.stem.startswith('_'):
        continue
    gera_pagina(caminho.stem, le_config(caminho))
