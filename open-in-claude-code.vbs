Option Explicit

Dim fso, shellApp, target, url
Set fso = CreateObject("Scripting.FileSystemObject")
Set shellApp = CreateObject("Shell.Application")

If WScript.Arguments.Count = 0 Then
    WScript.Quit 0
End If

target = Trim(WScript.Arguments(0))
Do While Left(target, 1) = """"
    target = Mid(target, 2)
Loop
Do While Right(target, 1) = """"
    target = Left(target, Len(target) - 1)
Loop

If target = "" Then
    WScript.Quit 0
End If

target = fso.GetAbsolutePathName(target)
If Not fso.FolderExists(target) Then
    MsgBox "Dossier introuvable : " & target, vbExclamation, "Ouvrir dans Claude Code"
    WScript.Quit 1
End If

url = "claude://code/new?folder=" & UrlEncodeUtf8(target) & "&source=os_open"
shellApp.ShellExecute url, "", "", "open", 1

Function UrlEncodeUtf8(str)
    Dim st, bytes, i, b, res
    Set st = CreateObject("ADODB.Stream")
    st.Type = 2 ' adTypeText
    st.Charset = "utf-8"
    st.Open
    st.WriteText str
    st.Position = 0
    st.Type = 1 ' adTypeBinary

    ' Skip UTF-8 BOM (EF BB BF) if present
    If st.Size >= 3 Then
        st.Position = 0
        bytes = st.Read(3)
        If AscB(MidB(bytes, 1, 1)) = &HEF And AscB(MidB(bytes, 2, 1)) = &HBB And AscB(MidB(bytes, 3, 1)) = &HBF Then
            st.Position = 3
        Else
            st.Position = 0
        End If
    End If

    If st.EOS Then
        st.Close
        UrlEncodeUtf8 = ""
        Exit Function
    End If

    bytes = st.Read
    st.Close

    res = ""
    For i = 1 To LenB(bytes)
        b = AscB(MidB(bytes, i, 1))
        If (b >= 48 And b <= 57) Or (b >= 65 And b <= 90) Or (b >= 97 And b <= 122) Or b = 45 Or b = 46 Or b = 95 Or b = 126 Then
            res = res & Chr(b)
        Else
            res = res & "%" & Right("0" & Hex(b), 2)
        End If
    Next
    UrlEncodeUtf8 = res
End Function
